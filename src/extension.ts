import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as xml2js from 'xml2js';
import { promisify } from 'util';

import { resolvePath, findWorkspaceRoot, resolveArgs } from './util/path';
import { DiagnosticStore } from './util/diagnosticStore';
import { StatusBar } from './util/statusBar';
import { CodeActionProvider } from './util/codeActions';
import { ProjectFileStore, writeSuppressionToProjectFile, isFileInCompilationDatabase, getCompilationDatabasePath, getBuildDirectory } from './util/files';
import { extractRelatedInformation, setUpDiagnostic, isCriticalWarning, decodeCppcheckEscapes } from './helpers/diagnosticHelpers';
import { processArguments, RawArguments, ScriptError, SeverityNumber, parseSeverity, severityToNumber } from './helpers/settingsHelpers';
import { getArguments } from './util/settingsFile';
import { AnalysisScheduler } from './util/analysisScheduler';
import { DocumentHashMemory, getDocumentSha1 } from './util/documentHash';
import { BuildDirLocks } from './util/buildDirLocks';

const execFileAsync = promisify(cp.execFile);

// Analyses of different files may run side by side, but never more than this many
const MAX_PARALLEL_ANALYSES = 2;
const scheduler = new AnalysisScheduler(MAX_PARALLEL_ANALYSES);
const buildDirLocks = new BuildDirLocks();

let projectFileStore: ProjectFileStore;
let diagnosticStore: DiagnosticStore;
let documentHashMemory: DocumentHashMemory;
let statusBar: StatusBar;

let previewAnalysisTimer: NodeJS.Timeout | undefined;
let previewedDocument: vscode.TextDocument | undefined;
let usesPremiumCppcheck = false;
let fullAnalysis: Promise<void> | undefined;

let lastScriptError = '';

// Returns undefined, after telling the user, when a script in the arguments fails
async function processArgumentsReported(raw: RawArguments, always: boolean): Promise<string[] | undefined> {
    try {
        const args = await processArguments(raw);
        lastScriptError = '';
        return args;
    } catch (err) {
        if (!(err instanceof ScriptError)) {
            throw err;
        }
        if (always || err.message !== lastScriptError) {
            vscode.window.showErrorMessage(err.message);
        }
        lastScriptError = err.message;
        return undefined;
    }
}

function isDocumentVisible(document: vscode.TextDocument): boolean {
    return vscode.window.visibleTextEditors.some(editor =>
        editor.document.uri.toString().replaceAll('\\', '/') === document.uri.toString().replaceAll('\\', '/'));
}

async function checkCppcheckAvailable(commandPath: string): Promise<boolean> {
    try {
        // No shell, like cp.spawn in runCppcheckProcess: the path is used as it is
        const { stdout } = await execFileAsync(commandPath, ['--version'], {
            cwd: findWorkspaceRoot(),
            timeout: 30000,
        });
        usesPremiumCppcheck = stdout.toLowerCase().includes('premium');
        return true;
    } catch {
        vscode.window.showErrorMessage(
            `Cppcheck: Could not find or run '${commandPath}'. ` +
            `Please install cppcheck or set 'cppcheck-official.path' correctly.`
        );
        return false;
    }
}

async function handleDocument(document: vscode.TextDocument): Promise<void> {
    // Cheap checks first, they run for every event
    if (!["c", "cpp"].includes(document.languageId)) {
        return;
    }
    if (documentHashMemory.isUnchanged(document)) {
        return;
    }
    if (!isDocumentVisible(document)) {
        return;
    }
    try {
        // Events for the same file that arrive close together are coalesced here
        await scheduler.run(document.uri.toString(), () => analyzeDocument(document));
    } catch (err) {
        // The user has already been told what went wrong, this keeps the event listeners from rejecting
        console.error('Cppcheck analysis failed:', err);
    }
}

async function analyzeDocument(document: vscode.TextDocument): Promise<void> {
    // The job may have waited for a while, so the file could have been analyzed, closed or hidden since
    if (documentHashMemory.isUnchanged(document) || !isDocumentVisible(document)) {
        return;
    }

    const config = vscode.workspace.getConfiguration();
    const isEnabled = config.get<boolean>("cppcheck-official.enable", true);
    const userPath = config.get<string>("cppcheck-official.path")?.trim() || "";
    const commandPath = userPath ? resolvePath(userPath) : "cppcheck";

    // If disabled, clear any existing diagnostics for this doc.
    if (!isEnabled) {
        diagnosticStore.clearForDocument(document.uri.toString());
        documentHashMemory.forget(document);
        return;
    }

    const processedArgs = await processArgumentsReported(getArguments(config), false);
    if (processedArgs === undefined) {
        return;
    }

    const cppcheckAvailable = await checkCppcheckAvailable(commandPath);
    if (!cppcheckAvailable) {
        return;
    }

    await runCppcheckOnFileXML(document, commandPath, processedArgs);

    diagnosticStore.applyMinSeverity(parseSeverity(config.get<string>("cppcheck-official.minSeverity", "info")));
    statusBar.updateMinSeverity();
}

// Always settles: resolves when the process has ended, rejects if it could not be started
function runCppcheckProcess(commandPath: string, args: string[]): Promise<{ code: number | null; xml: string }> {
    return new Promise((resolve, reject) => {
        const proc = cp.spawn(commandPath, args, { cwd: findWorkspaceRoot() });
        let xml = '';
        let out = '';
        proc.stderr.setEncoding('utf8').on('data', d => xml += d);
        proc.stdout.setEncoding('utf8').on('data', d => out += d);
        // if spawn fails (e.g. ENOENT or permission denied)
        proc.on('error', err => {
            console.error('Failed to start cppcheck:', err);
            vscode.window.showErrorMessage(`Cppcheck failed to start: ${err.message}`);
            reject(err);
        });
        proc.on('close', code => {
            if (code && code > 0) {
                // Non-zero code means an error has occured
                const message = out.trim().length > 0 ? out.trim() : `Cppcheck failed with code ${code} (unknown error)`;
                vscode.window.showErrorMessage(`${message}, Command: ${commandPath} ${args.join(' ')}`);
            }
            resolve({ code, xml });
        });
    });
}

// The errors of a cppcheck report, or undefined if the report cannot be parsed
async function parseCppcheckXml(xml: string): Promise<any[] | undefined> {
    try {
        const result = await new xml2js.Parser({ explicitArray: true }).parseStringPromise(xml);
        return result?.results?.errors?.[0]?.error ?? [];
    } catch (err) {
        console.error('XML parse error:', err);
        return undefined;
    }
}

// This method is called when your extension is activated.
// Your extension is activated the very first time the command is executed.
export async function activate(context: vscode.ExtensionContext) {    
    // Create a diagnostic collection.
    const diagnosticCollection = vscode.languages.createDiagnosticCollection("Cppcheck");
    context.subscriptions.push(diagnosticCollection);
    
    // We keep track of diagnostics + their meta data in diagnosticStore
    diagnosticStore = new DiagnosticStore(diagnosticCollection);
    // To keep track of document changes we save hashed versions of their content to documentHashMemory
    documentHashMemory = new DocumentHashMemory;
    // The ProjectFileStore is usd to keep track of the users project file through different context
    projectFileStore = new ProjectFileStore();
    
    statusBar = new StatusBar(projectFileStore);
    context.subscriptions.push(statusBar);

    // Set up code actions provider
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(
            { pattern: "**/*" },
            new CodeActionProvider(diagnosticStore, projectFileStore),
            {
                providedCodeActionKinds: [
                    vscode.CodeActionKind.QuickFix
                ]
            }
        )
    );

    // Register a command to push user to workspace settings from walkthrough
    context.subscriptions.push(
        vscode.commands.registerCommand(
            'cppcheck-official.configureArguments',
            async () => {
                await vscode.commands.executeCommand(
                    'workbench.action.openWorkspaceSettings',
                    'cppcheck-official.arguments'
                );
            }
        )
    );
    
    // Register a command to browse for the cppcheck executable, linked from the path setting
    context.subscriptions.push(
        vscode.commands.registerCommand(
            'cppcheck-official.browsePath',
            async () => {
                const config = vscode.workspace.getConfiguration('cppcheck-official');
                const currentPath = config.get<string>('path', '');
                const uris = await vscode.window.showOpenDialog({
                    canSelectFiles: true,
                    canSelectFolders: false,
                    canSelectMany: false,
                    title: 'Select the cppcheck executable',
                    openLabel: 'Select',
                    defaultUri: currentPath ? vscode.Uri.file(resolvePath(currentPath)) : undefined,
                    filters: process.platform === 'win32' ? { 'Executables': ['exe'], 'All files': ['*'] } : undefined
                });
                // User cancels the dialog -> uris === undefined
                if (!uris || uris.length === 0) {
                    return;
                }
                await config.update('path', uris[0].fsPath, vscode.ConfigurationTarget.Global);
                const inspected = config.inspect<string>('path');
                if (inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined) {
                    vscode.window.showWarningMessage(
                        `Cppcheck path saved to user settings, but it is overridden by the workspace setting '${inspected.workspaceFolderValue ?? inspected.workspaceValue}'.`
                    );
                }
            }
        )
    );

    // Register a command for suppressing a warning type
    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.suppressWarningAll",
            async (diagnosticCode : string, file? : string, symbolName? : string) => {
                const projectFileUri = projectFileStore.getUri();
                if (projectFileUri && projectFileStore.hasCppcheckProjectFile()) {
                    const success = await writeSuppressionToProjectFile(projectFileUri, diagnosticCode, file, symbolName);
                    if (success) {
                        // Construct information message to display to the user
                        const fileMessagePart = file ? ` for file ${file}` : ''; 
                        const symbolNameMessagePart = symbolName ? ` for symbol name ${symbolName}` : '';
                        const fileOrSymbolExtraMessage = file || symbolName ? '. Note: you have to re-analyze the file for the suppression to take effect.' : '';
                        const completeInformationMessageText = `Suppression of ${diagnosticCode} added to project file ${projectFileStore.getUri()?.toString()}${fileMessagePart}${symbolNameMessagePart}${fileOrSymbolExtraMessage}`;
                        vscode.window.showInformationMessage(completeInformationMessageText);
                    } else {
                        vscode.window.showErrorMessage(`Failed to add suppression of ${diagnosticCode} to project file ${projectFileStore.getUri()?.toString()}`);
                    }
                } else {
                    throw new Error(`Cppcheck Official error: Command 'cppcheck-official.suppressWarningAll' for project file level suppression called without project file present!`);
                }
            }
        )
    );

    // Register a command for hiding a warning
    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.hideWarning",
            async (uri : vscode.Uri, diagnosticCode : string, range : vscode.Range) => {
                diagnosticStore.hideWarning(uri.toString(), diagnosticCode, range);
            }
        )
    );

    // Register a command for hiding all warnings of a given type
    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.hideWarningType",
            async (diagnosticCode : string) => {
                diagnosticStore.hideType(diagnosticCode);
                statusBar.setHiddenTypesCount(diagnosticStore.hiddenTypeCount);
            }
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.suppressWarningAdvanced",
            async (diagnosticCode : string, doc : vscode.TextDocument, diagnostic : vscode.Diagnostic) => {
                const storedSymbolName = diagnosticStore.get(diagnostic)?.symbolName;
                const symbolExistsForDiagnostic = !!storedSymbolName;
                const file = await vscode.window.showInputBox(
                    {
                        value: doc.fileName,
                        title: symbolExistsForDiagnostic 
                        ? "Create Cppcheck Suppression by file and / or symbol (leave blank to skip file filter) (1/2)"
                        : "Create Cppcheck Suppression by file"
                    }
                );
                // User presses ESC -> file === undefined
                if (file === undefined) {
                    return;
                }
                let symbolName = null;
                if (symbolExistsForDiagnostic) {
                    symbolName = await vscode.window.showQuickPick(
                        [
                            {
                                label: `Symbol: ${storedSymbolName}`,
                                value: storedSymbolName
                            },
                            {
                                label: 'Not symbol specific',
                                value: null
                            },
                        ],
                        {
                            title: "Create Cppcheck Suppression by file and / or symbol (2/2)"
                        }
                    );
                    // User presses ESC -> symbolName === undefined
                    if (symbolName === undefined) {
                        return;
                    }
                }
                await vscode.commands.executeCommand('cppcheck-official.suppressWarningAll', diagnosticCode, file, symbolName?.value);
            }
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.selectMinSeverity",
            async () => {
                const current = vscode.workspace
                    .getConfiguration("cppcheck-official")
                    .get<string>("minSeverity", "info");

                const selection = await vscode.window.showQuickPick(
                    [
                        {
                            label: "Info",
                            description: current === "info" ? "Cppcheck analysis minimum level: Info" : "",
                            value: "info"
                        },
                        {
                            label: "Warning",
                            description: current === "warning" ? "Cppcheck analysis minimum level: Warning" : "",
                            value: "warning"
                        },
                        {
                            label: "Error",
                            description: current === "error" ? "Cppcheck analysis minimum level: Error" : "",
                            value: "error"
                        }
                    ],
                    {
                        title: "Select Mode"
                    }
                );
                if (!selection) {
                    return;
                }

                const target = vscode.workspace.workspaceFolders?.length
                    ? vscode.ConfigurationTarget.Workspace
                    : vscode.ConfigurationTarget.Global;

                await vscode.workspace
                    .getConfiguration("cppcheck-official")
                    .update(
                        "minSeverity",
                        selection.value,
                        target
                    );
                    
                // Clear diagnostics below severity level selected from the problems tab
                diagnosticStore.applyMinSeverity(parseSeverity(selection.value));
                statusBar.updateMinSeverity();
            }
        )
    );
    
    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.runFullAnalysis",
            async () => {

                const selection = await vscode.window.showQuickPick(
                    [
                        {
                            label: "1 thread",
                            description: "No parallel threads",
                            value: "-j1"
                        },
                        {
                            label: "2 threads",
                            description: "2 parallel threads",
                            value: "-j2"
                        },
                        {
                            label: "4 threads",
                            description: "4 parallel threads",
                            value: "-j4"
                        }
                    ],
                    {
                        title: "Select how many threads to run in parallel for full analysis"
                    }
                );
                if (!selection) {
                    return;
                }

                const config = vscode.workspace.getConfiguration();
                const userPath = config.get<string>("cppcheck-official.path")?.trim() || "";
                const commandPath = userPath ? resolvePath(userPath) : "cppcheck";

                const processedArgs = await processArgumentsReported(getArguments(config), false);
                if (processedArgs === undefined) {
                    return;
                }

                const cppcheckAvailable = await checkCppcheckAvailable(commandPath);
                if (!cppcheckAvailable) {
                    return;
                }

                // A second request while a full analysis is running joins it instead of starting another one
                if (!fullAnalysis) {
                    fullAnalysis = runFullAnalysis(commandPath, processedArgs, selection.value)
                        .finally(() => { fullAnalysis = undefined; });
                }
                await fullAnalysis;

                const minSevString = config.get<string>("cppcheck-official.minSeverity", "info");
                diagnosticStore.applyMinSeverity(parseSeverity(minSevString));
                statusBar.updateMinSeverity();
            }
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(
            "cppcheck-official.revealHiddenTypes",
            async () => {
                const currentHiddenTypes = Array.from(diagnosticStore.getHiddenTypes());
                const selection = await vscode.window.showQuickPick(
                    currentHiddenTypes.map((type) => {
                        return {
                            label: type,
                            value: type,
                        };
                    }),
                    {
                        title: "Click to reveal hidden warnings of type"
                    }
                );
                if (!selection) {
                    return;
                }
                diagnosticStore.revealType(selection.value);
                statusBar.setHiddenTypesCount(diagnosticStore.hiddenTypeCount);
            }
        )
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("cppcheck-official.minSeverity")) {
                statusBar.updateMinSeverity();
            }
        })
    );

    // Call update function once at setup to set the UI text to the settings current value
    statusBar.updateMinSeverity();

    // Listen for file saves.
    vscode.workspace.onDidSaveTextDocument(handleDocument, null, context.subscriptions);

    // Run cppcheck when a file is opened
    vscode.workspace.onDidOpenTextDocument(handleDocument, null, context.subscriptions);

    // Run cppcheck when changing files viewed in text editor
    vscode.window.tabGroups.onDidChangeTabs(async e => {
        clearTimeout(previewAnalysisTimer);
        for (const tab of e.changed) {
            if (tab.input instanceof vscode.TabInputText) {
                const uri = tab.input.uri;
                const document =
                    vscode.workspace.textDocuments.find(
                        doc => doc.uri.toString() === uri.toString()
                    ) ?? await vscode.workspace.openTextDocument(uri);
                // Only analyze previewed files if user stays on them for 10 seconds
                if (tab && tab.isPreview) {
                    previewAnalysisTimer = setTimeout(() => {
                        handleDocument(document);
                        previewedDocument = document;
                    }, 10000);
                } else {
                    // If file is properly opened we run analysis right away
                    handleDocument(document);
                }
            }
        }
        for (const tab of e.closed) {
            if (tab.input instanceof vscode.TabInputText) {
                const uri = tab.input.uri;
                const document =
                    vscode.workspace.textDocuments.find(
                        doc => doc.uri.toString() === uri.toString()
                    ) ?? await vscode.workspace.openTextDocument(uri);
                diagnosticStore.clearForDocument(document.uri.toString());
                documentHashMemory.forget(document);
            }
        }
    }, null, context.subscriptions);

    // Clear diagnostics of previewed files when no longer viewed
    vscode.window.onDidChangeActiveTextEditor(() => {
        if (previewedDocument) {
            diagnosticStore.clearForDocument(previewedDocument.uri.toString());
            documentHashMemory.forget(previewedDocument);
            previewedDocument = undefined;
        }
    });

    // Run cppcheck for all open files when the workspace is opened
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
        vscode.workspace.textDocuments.forEach(handleDocument);
    }, null, context.subscriptions);

    // Run cppcheck for all open files at activation (for already opened workspaces)
    vscode.workspace.textDocuments.forEach(handleDocument);

    // Clean up diagnostics when a file is closed
    vscode.workspace.onDidCloseTextDocument((document: vscode.TextDocument) => {
        diagnosticStore.clearForDocument(document.uri.toString());
        documentHashMemory.forget(document);
    }, null, context.subscriptions);
}

async function runCppcheckOnFileXML(
    document: vscode.TextDocument,
    commandPath: string,
    processedArgs: string[],
): Promise<void> {
    // Replace backslashes (used in paths in Windows environment)
    const filePath = document.fileName.replaceAll('\\', '/');
    
    // We always call cppcheck with severity level info, and then filter warnings when displaying them
    const minSevNum = SeverityNumber.Info;

    // Resolve paths for arguments where applicable
    const argsParsed = resolveArgs(processedArgs);
    
    const args = [
        '--enable=all',
        '--inline-suppr',
        '--xml',
        ...argsParsed,
    ].filter(Boolean);
    
    if (usesPremiumCppcheck) {
        args.push('--premium=safety-off');
    }

    let usingProjectFile = false;
    let absoluteProjectFilePath: string | undefined;
    const projectFileArgument = argsParsed.find((a) => a.includes('--project='));

    if (projectFileArgument !== undefined) {
        var projectFilePath = projectFileArgument.split('--project=')[1];
        absoluteProjectFilePath = resolvePath(projectFilePath);
        projectFileStore.setUri(vscode.Uri.file(absoluteProjectFilePath));

        var compilationDbPath;
        if (absoluteProjectFilePath.endsWith('.json')) {
            compilationDbPath = absoluteProjectFilePath;
        } else if (absoluteProjectFilePath.endsWith('.cppcheck')) {
            compilationDbPath = await getCompilationDatabasePath(absoluteProjectFilePath);
        }

        if (compilationDbPath) {
            const inCompilationDb = await isFileInCompilationDatabase(compilationDbPath, document.fileName);
            if (!inCompilationDb) {
                // Not a translation unit of the project (e.g. a header), nothing to analyze on its own
                return;
            }
        }
        usingProjectFile = true;
        args.push(`--file-filter=${filePath}`);
    } else {
        projectFileStore.clear();
        args.push(
        '--suppress=unusedFunction',
        '--suppress=missingInclude',
        '--suppress=missingIncludeSystem');
        args.push(filePath);
    }

    // Two cppcheck processes must not use the same build directory at the same time. This waits for a full
    // analysis, or the analysis of another file, that is using it
    const release = await buildDirLocks.acquire(await getBuildDirectory(argsParsed, absoluteProjectFilePath));
    statusBar.setRunning(true);
    try {
        // Done now that it is our turn: the warnings stay visible while we wait, and the file may have changed
        const analyzedHash = getDocumentSha1(document);
        const analyzedContentIsOnDisk = !document.isDirty;
        diagnosticStore.resetFile(document.uri.toString());
        documentHashMemory.forget(document);

        const { code, xml } = await runCppcheckProcess(commandPath, args);
        const errors = await parseCppcheckXml(xml);
        if (errors) {
            const diagnostics: Record<string, vscode.Diagnostic[]> = {};
            for (const e of errors) {
                try {
                    const locations = e.location || [];
                    if (!locations.length) {
                        continue;
                    }

                    const mainLoc = locations[locations.length - 1].$;
                    // If main location is not current file, we are not using a project file and warning is not critical then skip displaying warning
                    if (!isCriticalWarning(e.$.id) && usingProjectFile && !filePath.endsWith(mainLoc.file)) {
                        continue;
                    }

                    let mainLocDocument : vscode.TextDocument | undefined;
                    try {
                        mainLocDocument = await vscode.workspace.openTextDocument(mainLoc.file);
                    } catch {
                        // do nothing
                    }

                    // Cppcheck line number is 1-indexed, while VS Code uses 0-indexing
                    let line = Number(mainLoc.line) - 1;
                    // Invalid line number usually means non-analysis output 
                    if (isNaN(line) || line < 0 || line >= document.lineCount) {
                        if (isCriticalWarning(e.$.id)) {
                            line = 0;
                        } else {
                            continue;
                        }
                    }

                    // Cppcheck col number is 1-indexed, while VS Code uses 0-indexing
                    let col = Number(mainLoc.column) - 1;
                    if (isNaN(col) || col < 0 || !mainLocDocument || col > mainLocDocument.lineAt(line).text.length) {
                        col = 0;
                    }

                    const severity = parseSeverity(e.$.severity);
                    if (!isCriticalWarning(e.$.id) && severityToNumber(severity) < minSevNum) {
                        continue;
                    }

                    // If warning has a symbol we keep track of it
                    const symbolName = e.symbol?.[0] ?? '';
                    // Save line of code at main location if we can access it
                    const mainLocLine = mainLocDocument?.lineAt(line)?.text ?? '';
                    
                    // Set up a vscode.diagnostic object
                    const colEnd = mainLocDocument ? mainLocDocument.lineAt(line).text.length : col;
                    const message = isCriticalWarning(e.$.id) && e.$.verbose ? decodeCppcheckEscapes(e.$.verbose) : e.$.msg;
                    const diagnostic = setUpDiagnostic(line, col, line, colEnd, e.$.id, message, severity);

                    diagnosticStore.track(diagnostic, { symbolName, mainLocLine });

                    // Parse Related Information
                    const relatedInfos: vscode.DiagnosticRelatedInformation[] = await extractRelatedInformation(locations);
                    if (relatedInfos.length > 0) {
                        diagnostic.relatedInformation = relatedInfos;
                    }
                    const diagnosticFile = mainLoc.file;
                    var diagnosticFileIsOpenDocument = diagnosticFile === document.fileName;
                    if (!diagnosticFile.includes('/')) {
                        // If we do not have file path but only name we asume diagnosed file is open document if they share name
                        if (document.fileName.endsWith(diagnosticFile)) {
                            diagnosticFileIsOpenDocument = true;
                        }
                    }
                    if (diagnosticFileIsOpenDocument) {
                        const uri = document.uri.toString();
                        if (diagnostics[uri] === null || diagnostics[uri] === undefined) {
                            diagnostics[uri] = [];
                        }
                        diagnostics[uri].push(diagnostic);
                    } else {
                        if (mainLocDocument) {
                            // Proceed if we have the document
                            const uri = mainLocDocument.uri.toString();
                            if (diagnostics[uri] === null || diagnostics[uri] === undefined) {
                                diagnostics[uri] = [];
                            }
                            diagnostics[uri].push(diagnostic);
                        }
                    }
                    } catch (err) {
                        // One malformed entry must not cost the warnings of all the others
                        console.error(`Skipped cppcheck error ${e?.$?.id}:`, err);
                    }
            }
            diagnosticStore.add(diagnostics, document.uri.toString());
        }
        // If checks have run without error, remember which content was analyzed
        if (!code && errors && analyzedContentIsOnDisk) {
            documentHashMemory.remember(document, analyzedHash);
        }
    } finally {
        statusBar.setRunning(false);
        release();
    }
}

async function runFullAnalysis(
    commandPath: string,
    processedArgs: string[],
    threadsOption: string,
): Promise<void> {
    // We always call cppcheck with severity level info, and then filter warnings when displaying them
    const minSevNum = SeverityNumber.Info;
    
    // Resolve paths for arguments where applicable
    const argsParsed = resolveArgs(processedArgs);
    const projectFileArgument = argsParsed.find((a) => a.includes('--project='));

    if (projectFileArgument === undefined) {
        throw new Error("Full analysis called without specified project file!");
    }

    var projectFilePath = projectFileArgument.split('--project=')[1];
    projectFileStore.clear();
    projectFileStore.setUri(vscode.Uri.file(projectFilePath));

    const args = [
        '--enable=all',
        '--inline-suppr',
        '--xml',
        threadsOption,
        ...argsParsed,
    ].filter(Boolean);

    if (usesPremiumCppcheck) {
        args.push('--premium=safety-off');
    }

    // Waits for analyses of single files that use the same build directory, and keeps new ones from starting
    const release = await buildDirLocks.acquire(await getBuildDirectory(argsParsed, projectFilePath));
    statusBar.setRunning(true);
    try {
        // Cleared now that it is our turn, so the warnings stay visible while we wait
        diagnosticStore.clearAll();

        const { xml } = await runCppcheckProcess(commandPath, args);
        const errors = await parseCppcheckXml(xml);
        if (errors) {
            const diagnostics: Record<string, vscode.Diagnostic[]> = {};
            for (const e of errors) {
                try {
                    const locations = e.location || [];
                    if (!locations.length) {
                        continue;
                    }

                    const mainLoc = locations[locations.length - 1].$;
                    let mainLocDocument : vscode.TextDocument | undefined;
                    try {
                        mainLocDocument = await vscode.workspace.openTextDocument(mainLoc.file);
                    } catch {
                        // If we can't open the file in the context of a full analysis we have no reference to where the error is occurring and are forced to skip it
                        vscode.window.showInformationMessage(`Unable to find location of error [${e.$.id}]: ${e.$.msg}`);
                        continue;
                    }

                    // Cppcheck line number is 1-indexed, while VS Code uses 0-indexing
                    let line = Number(mainLoc.line) - 1;
                    // Invalid line number usually means non-analysis output
                    if (isNaN(line) || line < 0 || line >= mainLocDocument.lineCount) {
                        if (isCriticalWarning(e.$.id)) {
                            line = 0;
                        } else {
                            continue;
                        }
                    }

                    // Cppcheck col number is 1-indexed, while VS Code uses 0-indexing
                    let col = Number(mainLoc.column) - 1;
                    if (isNaN(col) || col < 0 || col > mainLocDocument.lineAt(line).text.length) {
                        col = 0;
                    }

                    const severity = parseSeverity(e.$.severity);
                    if (!isCriticalWarning(e.$.id) && severityToNumber(severity) < minSevNum) {
                        continue;
                    }

                    // If warning has a symbol we keep track of it
                    const symbolName = e.symbol?.[0] ?? '';
                    // Save line of code at main location
                    const mainLocLine = mainLocDocument.lineAt(line).text;

                    // Set up a vscode.diagnostic object
                    const colEnd = mainLocDocument ? mainLocDocument.lineAt(line).text.length : col;
                    const message = isCriticalWarning(e.$.id) && e.$.verbose ? decodeCppcheckEscapes(e.$.verbose) : e.$.msg;
                    const diagnostic = setUpDiagnostic(line, col, line, colEnd, e.$.id, message, severity);
                    
                    diagnosticStore.track(diagnostic, { symbolName, mainLocLine });

                    // Parse Related Information
                    const relatedInfos: vscode.DiagnosticRelatedInformation[] = await extractRelatedInformation(locations);
                    if (relatedInfos.length > 0) {
                        diagnostic.relatedInformation = relatedInfos;
                    }

                    const uri = mainLocDocument.uri.toString();
                    if (diagnostics[uri] === null || diagnostics[uri] === undefined) {
                        diagnostics[uri] = [];
                    }
                    diagnostics[uri].push(diagnostic);
                } catch (err) {
                    // One malformed entry must not cost the warnings of all the others
                    console.error(`Skipped cppcheck error ${e?.$?.id}:`, err);
                }
            }

            diagnosticStore.add(diagnostics);
        }
    } finally {
        statusBar.setRunning(false);
        release();
    }
}

// This method is called when your extension is deactivated
export function deactivate() {}

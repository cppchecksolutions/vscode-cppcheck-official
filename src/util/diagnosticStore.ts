// util/diagnosticStore.ts
import * as vscode from 'vscode';
import { diagnosticsUnion, getDiagnosticCode } from './diagnostics';
import { severityToNumber } from '../helpers/settingsHelpers';
import { isCriticalWarning } from '../helpers/diagnosticHelpers';

export interface DiagnosticMetadata {
    symbolName?: string;
    mainLocLine?: string;
    // Hidden with "Hide this warning". Lasts until the file is analysed again, which creates new warnings
    hiddenByUser: boolean;
}

// What the code action provider needs, and nothing more
export interface DiagnosticMetadataReader {
    get(diagnostic: vscode.Diagnostic): DiagnosticMetadata | undefined;
}

export class DiagnosticStore implements DiagnosticMetadataReader {
    // Keyed on the diagnostic object, so entries disappear together with the diagnostics
    private readonly metadata = new WeakMap<vscode.Diagnostic, DiagnosticMetadata>();
    private readonly diagnosticsByUri = new Map<string, vscode.Diagnostic[]>();
    private readonly sourcesByUri = new Map<string, Set<string>>();
    private readonly hiddenTypes = new Set<string>();

    // The severity filter. The lowest level shows everything
    private minSeverity = vscode.DiagnosticSeverity.Information;

    constructor(private readonly collection: vscode.DiagnosticCollection) {}

    add(diagnostics: Record<string, vscode.Diagnostic[]>, sourceDocumentUri?: string) {
        for (const [uri, incoming] of Object.entries(diagnostics)) {
            // If file has existing diagnostics from analyzing other files we do not want to overwrite those
            const existing = this.diagnosticsByUri.get(uri);
            this.diagnosticsByUri.set(uri, existing ? diagnosticsUnion(incoming, existing.flat()) : incoming);

            if (sourceDocumentUri) {
                let sources = this.sourcesByUri.get(uri);
                if (!sources) {
                    sources = new Set();
                    this.sourcesByUri.set(uri, sources);
                }
                // NOTE: uri can be the same as sourceDocumentUri
                sources.add(sourceDocumentUri);
            }
        }
    }

    get(diagnostic: vscode.Diagnostic): DiagnosticMetadata | undefined {
        return this.metadata.get(diagnostic);
    }

    // Call once for every diagnostic created from cppcheck output (was metadataStore.set with hidden: false)
    track(diagnostic: vscode.Diagnostic, info: { symbolName?: string; mainLocLine?: string }) {
        this.metadata.set(diagnostic, { ...info, hiddenByUser: false });
    }

    get hiddenTypeCount() { return this.hiddenTypes.size; }
    getHiddenTypes(): string[] { return Array.from(this.hiddenTypes); }

    // Start of a full analysis
    clearAll() {
        this.diagnosticsByUri.clear();
        this.sourcesByUri.clear();
    }

    // Start of a single file analysis
    resetFile(uri: string) {
        this.diagnosticsByUri.set(uri, []);
    }

    hideWarning(uri: string, code: string, range: vscode.Range) {
        this.diagnosticsByUri.get(uri)?.forEach(d => {
            if (String(getDiagnosticCode(d)) === code && d.range.isEqual(range)) {
                this.metadata.set(d, { ...this.metadata.get(d), hiddenByUser: true });
            }
        });
        this.refresh();
    }

    hideType(code: string) {
        this.hiddenTypes.add(code);
        this.refresh();
    }

    revealType(code: string) {
        this.hiddenTypes.delete(code);
        this.refresh();
    }

    applyMinSeverity(minSeverity: vscode.DiagnosticSeverity) {
        this.minSeverity = minSeverity;
        this.refresh();
    }

    clearForDocument(documentUri: string) {
        // Files whose warnings come (only) from the closed document have their diagnostics cleared
        for (const [fileUri, sources] of this.sourcesByUri) {
            if (!sources.has(documentUri)) {
                continue;
            }
            if (sources.size <= 1) {
                this.diagnosticsByUri.delete(fileUri);
                this.collection.delete(vscode.Uri.parse(fileUri));
                sources.clear();
                this.refresh();
            } else {
                sources.delete(documentUri);
            }
        }
    }

    refresh() {
        this.collection.clear();
        this.diagnosticsByUri.forEach((diagnostics, uri) => {
            this.collection.set(vscode.Uri.parse(uri), diagnostics.filter(d => !this.isHidden(d)));
        });
    }

    // Why a warning is not displayed. Each reason is checked on its own, so none of them can undo another
    private isHidden(diagnostic: vscode.Diagnostic): boolean {
        if (this.metadata.get(diagnostic)?.hiddenByUser) {
            return true;
        }
        const code = getDiagnosticCode(diagnostic);
        if (code !== undefined && this.hiddenTypes.has(String(code))) {
            return true;
        }
        // Critical warnings are shown whatever the severity filter is
        if (code !== undefined && isCriticalWarning(String(code))) {
            return false;
        }
        return severityToNumber(diagnostic.severity) < severityToNumber(this.minSeverity);
    }
}
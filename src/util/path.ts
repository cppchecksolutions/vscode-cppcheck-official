import * as path from "path";
import * as os from "os";
import * as vscode from 'vscode';

const pathVariableArgs = [
    '--project',
    '--addon',
    '--suppressions-list',
    '--include',
    '--rule-file',
];

// Options whose value is always a path, also when it looks like a plain name such as "build". The value follows the
// option directly: "--cppcheck-build-dir=<dir>" and "-I<dir>" (-I has no "=")
const alwaysPathArgs = ['--cppcheck-build-dir=', '-I'];

// "-I <dir>": the directory can also be the next argument
const separateValueArgs = ['-I'];

// Splits a string of arguments on spaces, unless they are within double quotes. The quotes are removed
export function tokenizeArguments(args: string): string[] {
    return (args.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((arg) => arg.replaceAll('"', ""));
}

export function splitArgsAndResolvePaths(args: string): Array<string> {
    return resolveArgs(tokenizeArguments(args));
}

export function resolveArgs(parsedArgs: string[]): Array<string> {
    const result: string[] = [];
    for (let i = 0; i < parsedArgs.length; i++) {
        const cleanedArg = parsedArgs[i];

        // "-I <dir>": the directory is the next argument, unless that one is an option
        const next = parsedArgs[i + 1];
        if (separateValueArgs.includes(cleanedArg) && next !== undefined && !next.startsWith('-')) {
            result.push(cleanedArg, resolvePath(next));
            i++;
            continue;
        }

        const pathOption = alwaysPathArgs.find((o) => cleanedArg.startsWith(o) && cleanedArg.length > o.length);
        if (pathOption) {
            result.push(pathOption + resolvePath(cleanedArg.slice(pathOption.length)));
            continue;
        }

        const isPathArgument = pathVariableArgs.some((a) =>
            cleanedArg.startsWith(a)
        );

        // Some arguments, such as addon, may be either a path or the name of a built-in addon.
        if (isPathArgument && looksLikePath(cleanedArg)) {
            const splitArg = cleanedArg.split("=");
            result.push(`${splitArg[0]}=${resolvePath(splitArg.slice(1).join("="))}`);
            continue;
        }

        result.push(cleanedArg);
    }
    return result;
}

export function looksLikePath(arg: string): boolean {
    if (
        arg.includes('/')
        || arg.includes('\\')
        || arg.startsWith('.')
        || /\.[^/\\]+$/.test(arg) // filename with extension
    ) {
        return true;
    }
    return false;
}

export function findWorkspaceRoot(): string {
    const folders = vscode.workspace.workspaceFolders;
    const workspaceRoot = folders && folders.length > 0
        ? folders[0].uri.fsPath
        : process.cwd();
    return workspaceRoot;
}

export function resolvePath(argPath: string): string {
    const workspaceRoot = findWorkspaceRoot();

    // Expand ${workspaceFolder}
    if (argPath.includes("${workspaceFolder}")) {
        argPath = argPath.replace("${workspaceFolder}", workspaceRoot);
    }

    // Expand tilde (~) to home directory
    if (argPath.startsWith("~")) {
        argPath = path.join(os.homedir(), argPath.slice(1));
    }

    // Expand ./ or ../ relative paths (relative to workspace root if available)
    if (argPath.startsWith("./") || argPath.startsWith("../")) {
        argPath = path.resolve(workspaceRoot, argPath);
    }

    // If still not absolute, treat it as relative to workspace root
    if (!path.isAbsolute(argPath)) {
        argPath = path.join(workspaceRoot, argPath);
    }
    return argPath;
}
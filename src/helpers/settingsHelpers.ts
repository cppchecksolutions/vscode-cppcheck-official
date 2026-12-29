import { runCommand } from "../util/scripts";
import * as vscode from 'vscode';

export enum SeverityNumber {
    Info = 0,
    Warning = 1,
    Error = 2
}

import { tokenizeArguments } from '../util/path';

// The arguments setting as it comes from VS Code or from cppcheck.json: a string that still has to be split
// into arguments, or a list in which every item is one argument
export type RawArguments = string | string[];

// A list written as text: ["--enable=style,warning", "--suppress=a b:c.c"]. Returns undefined if the text is not a list
export function parseArgumentList(text: string): string[] | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
            // Every item is one argument, also if it contains spaces, commas or brackets
            return parsed;
        }
    } catch {
        // Not valid JSON: [--enable=all, --inline-suppr] or a Windows path with backslashes
    }
    // Lenient form: items separated by commas. A comma inside quotes belongs to the item. An item is split on
    // spaces like a string, so a value with a space has to be quoted or written as JSON
    return (trimmed.slice(1, -1).match(/(?:[^,"]+|"[^"]*")+/g) ?? []).flatMap(item => tokenizeArguments(item));
}

// An argument that contains @(command) runs the command and uses its output, which is expected to be wrapped in @()
async function substituteScript(args: string): Promise<string> {
    if (!args.includes('@(')) {
        return args;
    }
    const scriptCommand = args.split("@(")[1].split(")")[0];
    const scriptOutput = await runCommand(scriptCommand);
    // We expect that the script output that is to be used as arguments will be wrapped with @()
    const scriptOutputTrimmed = scriptOutput.split("@(")[1].split(")")[0];
    return args.split("@(")[0] + scriptOutputTrimmed + args.split(")")?.[1];
}

// The arguments as a list with one entry for every argument
export async function processArguments(raw: RawArguments): Promise<string[]> {
    const items = typeof raw === 'string' ? parseArgumentList(raw) : raw;

    if (items === undefined) {
        // One string, like "--enable=all --inline-suppr". The script is run first, its command may contain spaces
        return tokenizeArguments(await substituteScript(raw as string));
    }

    // A list: every item is one argument. Only the output of a script, which can be several arguments, is split
    const result: string[] = [];
    for (const item of items) {
        if (item.includes('@(')) {
            result.push(...tokenizeArguments(await substituteScript(item)));
        } else {
            result.push(item);
        }
    }
    return result;
}


export function parseSeverity(str: string): vscode.DiagnosticSeverity {
    const lower = str.toLowerCase();
    if (lower.includes("error")) {
        return vscode.DiagnosticSeverity.Error;
    } else if (lower.includes("warning")) {
        return vscode.DiagnosticSeverity.Warning;
    } else {
        return vscode.DiagnosticSeverity.Information;
    }
}

export function severityToNumber(sev: vscode.DiagnosticSeverity): SeverityNumber {
    switch (sev) {
        case vscode.DiagnosticSeverity.Error: return SeverityNumber.Error;
        case vscode.DiagnosticSeverity.Warning: return SeverityNumber.Warning;
        default: return SeverityNumber.Info;
    }
}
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

// Splits the text between the brackets of a list into arguments. Arguments are separated by commas and spaces,
// except inside double quotes and inside @(...). Backslashes are ordinary characters, so a Windows path such as
// C:\tools\new is kept as written, with one exception, like on the Windows command line: backslashes directly
// before a double quote. 2n backslashes are n backslashes and a quote that starts or ends a quoted part, and
// 2n+1 backslashes are n backslashes and a literal quote character.
// Without quoteEscapes every backslash is an ordinary character.
function scanArgumentList(text: string, quoteEscapes: boolean): { items: string[]; unterminated: boolean } {
    const items: string[] = [];
    let current = '';
    let hasItem = false;
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];

        if (char === '\\' && quoteEscapes) {
            let run = 1;
            while (text[i + run] === '\\') {
                run++;
            }
            hasItem = true;
            if (text[i + run] === '"') {
                current += '\\'.repeat(Math.floor(run / 2));
                if (run % 2 === 1) {
                    current += '"';
                    i += run;       // the backslashes and the escaped quote
                } else {
                    i += run - 1;   // the backslashes, the quote itself is handled in the next round
                }
            } else {
                current += '\\'.repeat(run);
                i += run - 1;
            }
            continue;
        }

        // A script is not split at its spaces, it is run later by processArguments
        if (!inQuotes && text.startsWith('@(', i)) {
            const end = text.indexOf(')', i);
            if (end !== -1) {
                current += text.slice(i, end + 1);
                hasItem = true;
                i = end;
                continue;
            }
        }

        if (char === '"') {
            inQuotes = !inQuotes;
            hasItem = true;
            continue;
        }
        if (!inQuotes && (char === ',' || /\s/.test(char))) {
            if (hasItem) {
                items.push(current);
                current = '';
                hasItem = false;
            }
            continue;
        }
        current += char;
        hasItem = true;
    }
    if (hasItem) {
        items.push(current);
    }
    return { items, unterminated: inQuotes };
}

// A list written as text: ["--enable=style,warning", "--suppress=a b:c.c", "-DSTR=\"a b\""].
// Returns undefined if the text is not a list. This is not JSON, see scanArgumentList for the rules
export function parseArgumentList(text: string): string[] | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return undefined;
    }
    const inner = trimmed.slice(1, -1);
    const withEscapes = scanArgumentList(inner, true);
    if (!withEscapes.unterminated) {
        return withEscapes.items;
    }
    // A quote that is never closed. Most likely a backslash at the end of a quoted Windows path, like "C:\include\"
    return scanArgumentList(inner, false).items;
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
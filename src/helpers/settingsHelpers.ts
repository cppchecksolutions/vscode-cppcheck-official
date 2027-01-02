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
// C:\tools\new is kept as written. The one exception is a backslash directly before a double quote:
//  - \" is a literal quote character, as in -DSTR=\"a b\". Inside quotes they come in pairs, the second one
//    ends the quoted value that the first one started, whatever follows it: "-DMSG=\"a\" \"b\""
//  - but inside quotes, a \" that does not end such a pair and is followed by a comma, a space or the end closes
//    the quoted part, and the backslash belongs to the item, as in "C:\inc\"
function parseArgumentItems(text: string): string[] {
    const items: string[] = [];
    let current = '';
    let hasItem = false;
    let inQuotes = false;
    // Inside quotes: an escaped quote has been seen that starts a quoted value and waits for the \" that ends it
    let escapedQuoteOpen = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];

        if (char === '\\' && text[i + 1] === '"') {
            hasItem = true;
            if (inQuotes && !escapedQuoteOpen) {
                const after = text[i + 2];
                if (after === undefined || after === ',' || /\s/.test(after)) {
                    // Ends the quoted part. The quote itself is handled in the next round
                    current += '\\';
                    continue;
                }
            }
            // A literal quote. Inside quotes the first one of a pair starts a quoted value, the second ends it
            current += '"';
            i++;
            if (inQuotes) {
                escapedQuoteOpen = !escapedQuoteOpen;
            }
            continue;
        }

        // A script is not split at its spaces, it is run later by processArguments
        if (!inQuotes && text.startsWith('@(', i)) {
            const end = findScriptEnd(text, i);
            if (end !== -1) {
                current += text.slice(i, end + 1);
                hasItem = true;
                i = end;
                continue;
            }
        }

        if (char === '"') {
            inQuotes = !inQuotes;
            escapedQuoteOpen = false;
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
    return items;
}

// A list written as text: ["--enable=style,warning", "--suppress=a b:c.c", "-DSTR=\"a b\""].
// Returns undefined if the text is not a list. This is not JSON, see parseArgumentItems for the rules
export function parseArgumentList(text: string): string[] | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return undefined;
    }
    return parseArgumentItems(trimmed.slice(1, -1));
}

// A script in the arguments failed or gave something unusable. The message is meant for the user
export class ScriptError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ScriptError';
    }
}

const shorten = (text: string, max = 300) => text.length > max ? text.slice(0, max) + '...' : text;

// The index of the ")" that ends the "@(" at `start`, or -1 if there is none. Parentheses can be nested, and
// parentheses within double quotes do not count, so both a command and the arguments it prints may contain them
export function findScriptEnd(text: string, start: number): number {
    let depth = 0;
    let inQuotes = false;
    for (let i = start + 1; i < text.length; i++) {
        const char = text[i];
        if (char === '"') {
            inQuotes = !inQuotes;
        } else if (!inQuotes && char === '(') {
            depth++;
        } else if (!inQuotes && char === ')') {
            depth--;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}

// Runs a script. Its output has to contain the arguments wrapped in @(...), anything else it prints is ignored
async function runScript(command: string): Promise<string> {
    let output: string;
    try {
        output = await runCommand(command);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ScriptError(`Cppcheck: the script @(${command}) in the arguments failed: ${shorten(reason)}`);
    }
    const start = output.indexOf('@(');
    const end = start === -1 ? -1 : findScriptEnd(output, start);
    if (end === -1) {
        throw new ScriptError(
            `Cppcheck: the output of the script @(${command}) has no arguments wrapped in @(...). ` +
            `Output: ${shorten(output.trim()) || '(empty)'}`
        );
    }
    return output.slice(start + 2, end);
}

// Replaces every @(command) with the arguments that the command prints. Text around the scripts is kept as it is.
// The output of a script is not searched for scripts again
async function substituteScripts(args: string): Promise<string> {
    let result = '';
    let position = 0;
    for (;;) {
        const start = args.indexOf('@(', position);
        if (start === -1) {
            break;
        }
        const end = findScriptEnd(args, start);
        if (end === -1) {
            throw new ScriptError(`Cppcheck: "@(" in the arguments is not closed with ")": ${shorten(args.slice(start))}`);
        }
        result += args.slice(position, start) + await runScript(args.slice(start + 2, end));
        position = end + 1;
    }
    return result + args.slice(position);
}

// The arguments as a list with one entry for every argument
export async function processArguments(raw: RawArguments): Promise<string[]> {
    const items = typeof raw === 'string' ? parseArgumentList(raw) : raw;

    if (items === undefined) {
        // One string, like "--enable=all --inline-suppr". The script is run first, its command may contain spaces
        return tokenizeArguments(await substituteScripts(raw as string));
    }

    // A list: every item is one argument. Only the output of a script, which can be several arguments, is split
    const result: string[] = [];
    for (const item of items) {
        if (item.includes('@(')) {
            result.push(...tokenizeArguments(await substituteScripts(item)));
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
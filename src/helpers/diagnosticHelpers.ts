import * as vscode from 'vscode';
import { documentationLinkMap, getPremiumCertLink } from '../util/documentation';
interface locationObject {
    info: string,
    line: string,
    column: string,
    file: string,
}

interface XmlAnalysisOutput {
    $: locationObject;
}

const criticalWarningTypes = [
    'cppcheckError',
    'cppcheckLimit',
    'includeNestedTooDeeply',
    'internalAstError',
    'instantiationError',
    'internalError',
    'missingFile',
    'premium-internalError',
    'premium-invalidArgument',
    'premium-invalidLicense',
    'preprocessorErrorDirective',
    'syntaxError',
    'unhandledChar',
    'unknownMacro'
];

export const isCriticalWarning = (id: string) => criticalWarningTypes.includes(id);

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: number[]): string | undefined {
    try {
        return strictUtf8.decode(Uint8Array.from(bytes));
    } catch {
        return undefined;
    }
}

// Control characters that are decoded. The others are left as text, because a path such as
// C:\project\001\src looks the same as an escaped control character
const DECODED_CONTROL_CHARACTERS = new Set([0x09, 0x0a, 0x0d]);

// The byte of a \ooo escape at position i, but only if cppcheck could have produced it
function escapedByteAt(s: string, i: number): number | undefined {
    if (s[i] !== '\\') {
        return undefined;
    }
    const digits = s.slice(i + 1, i + 4);
    if (!/^[0-3][0-7]{2}$/.test(digits)) {
        return undefined;
    }
    const byte = parseInt(digits, 8);
    // cppcheck never escapes printable ASCII, so for example \100 is a literal backslash followed by 100
    return byte < 0x20 || byte >= 0x7f ? byte : undefined;
}

// cppcheck writes every byte that is not printable ASCII as a backslash and three octal digits, but leaves a
// literal backslash alone. The two cannot always be told apart, so something is only decoded when it could
// have been produced by cppcheck and, for non ASCII, when the bytes together form valid UTF-8.
export function decodeCppcheckEscapes(s: string): string {
    let result = '';
    let i = 0;
    while (i < s.length) {
        const first = escapedByteAt(s, i);
        if (first !== undefined && first < 0x80 && DECODED_CONTROL_CHARACTERS.has(first)) {
            result += String.fromCharCode(first);
            i += 4;
            continue;
        }
        if (first !== undefined && first >= 0x80) {
            const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 0;
            if (length > 0) {
                const bytes = [first];
                for (let k = 1; k < length; k++) {
                    const next = escapedByteAt(s, i + 4 * k);
                    if (next === undefined) {
                        break;
                    }
                    bytes.push(next);
                }
                const decoded = bytes.length === length ? decodeUtf8(bytes) : undefined;
                if (decoded !== undefined) {
                    result += decoded;
                    i += 4 * length;
                    continue;
                }
            }
        }
        // Not an escape, or not a valid one: most likely a literal backslash followed by digits, as in C:\2024\src
        result += s[i];
        i += 1;
    }
    return result;
}

export function setUpDiagnostic(lineStart : number, colStart : number, lineEnd : number, colEnd : number, warningId : string, warningMessage : string, severity : vscode.DiagnosticSeverity) {
    const range = new vscode.Range(lineStart, colStart, lineEnd, colEnd);
    const diagnostic = new vscode.Diagnostic(range, warningMessage, severity);
    diagnostic.source = "cppcheck";
    // If we have a link to documentation, include it
    diagnostic.code = documentationLinkMap[warningId] ? {
        value: warningId,
        target: vscode.Uri.parse(documentationLinkMap[warningId])
    } : getPremiumCertLink(warningId) ? {
        value: warningId,
        target: vscode.Uri.parse(getPremiumCertLink(warningId))
    } : warningId;
    return diagnostic;
}

export async function extractRelatedInformation(locations : Array<XmlAnalysisOutput>) {
    // Only extract relatedInfo for multi-location warnings
    if (locations.length <= 1) {
        return [];
    }
    const relatedInfos: vscode.DiagnosticRelatedInformation[] = [];
    for (let i = 1; i <= locations.length; i++) {
        // Related information is ordered in reverse in XML object
        const loc = locations[locations.length - i].$;
        const msg = loc.info;
        const lLine = Number(loc.line) - 1;
        let lCol = Number(loc.column) - 1;

        if (msg === null || msg === undefined || isNaN(lLine) || lLine < 0) {
            continue;
        }

        if (isNaN(lCol) || lCol < 0) {
            lCol = 0;
        }
        
        var relatedDocument : vscode.TextDocument | undefined;
        try {
            relatedDocument = await vscode.workspace.openTextDocument(loc.file);
        } catch {
            // Do nothing
        }

        if (isNaN(lLine) || lLine < 0 || (relatedDocument && lLine >= relatedDocument.lineCount)) {
            continue;
        }

        if (relatedDocument && lCol > relatedDocument.lineAt(lLine).text.length) {
            continue;
        }

        const relatedRange = new vscode.Range(
            lLine, lCol,
            lLine, relatedDocument ? relatedDocument.lineAt(lLine).text.length : lCol
        );
        relatedInfos.push(
            new vscode.DiagnosticRelatedInformation(
                new vscode.Location(relatedDocument ? relatedDocument.uri : vscode.Uri.file(''), relatedRange),
                msg
            )
        );
    }
    return relatedInfos;
}
import {
  ParameterInformation,
  Position,
  SignatureHelp,
  SignatureInformation,
  TextDocument
} from "vscode-languageserver/node";
import { ProjectIndex } from "../projectIndex";
import { THYMELEAF_EXECUTION_OBJECTS } from "./featureUtils";

export function provideSignatureHelp(
  document: TextDocument,
  position: Position,
  index: ProjectIndex
): SignatureHelp | undefined {
  if (document.languageId !== "html") return undefined;

  const text = document.getText();
  const offset = document.offsetAt(position);
  const windowStart = Math.max(0, offset - 240);
  const before = text.slice(windowStart, offset);

  const openCall = findOpenCallContext(before);
  if (!openCall) return undefined;

  const { prefixText, activeParameter } = openCall;

  // 1. Execution object method call: #strings.substring(
  const execMatch = /(#[\w$]+)\.([\w$]+)\s*$/.exec(prefixText);
  if (execMatch) {
    const execName = execMatch[1];
    const methodName = execMatch[2];
    const execObj = THYMELEAF_EXECUTION_OBJECTS[execName];
    if (!execObj) return undefined;

    const matchingMethods = execObj.methods.filter((m) => m.name.split("(", 1)[0] === methodName);
    if (matchingMethods.length === 0) return undefined;

    const signatures: SignatureInformation[] = matchingMethods.map((method) => {
      const openIdx = method.name.indexOf("(");
      const closeIdx = method.name.lastIndexOf(")");
      const paramsRaw = openIdx >= 0 && closeIdx > openIdx
        ? method.name.slice(openIdx + 1, closeIdx)
        : "";
      const params: ParameterInformation[] = paramsRaw
        ? paramsRaw.split(",").map((p) => ({ label: p.trim() }))
        : [];
      return {
        label: `${execName}.${method.name}: ${method.returnType}`,
        documentation: method.documentation,
        parameters: params
      };
    });

    const bestSignatureIndex = Math.max(
      0,
      signatures.findIndex((s) => (s.parameters?.length ?? 0) > activeParameter)
    );
    return {
      signatures,
      activeSignature: bestSignatureIndex,
      activeParameter
    };
  }

  // 2. Parameterized fragment call: ~{template :: fragment(
  const fragMatch = /~\{([^:}]*)::([^:(}]+)\s*$/.exec(prefixText);
  if (fragMatch) {
    const rawTemplate = fragMatch[1].trim();
    const fragName = fragMatch[2].trim();
    const targetTemplate = rawTemplate
      ? index.findTemplate(rawTemplate)
      : index.findTemplateByUri(document.uri);
    const fragment = targetTemplate?.fragments.find((f) => f.name === fragName);
    if (!fragment?.parameters || fragment.parameters.length === 0) return undefined;

    const params: ParameterInformation[] = fragment.parameters.map((p) => ({ label: p }));
    return {
      signatures: [{
        label: `${fragName}(${fragment.parameters.join(", ")})`,
        parameters: params
      }],
      activeSignature: 0,
      activeParameter: Math.min(activeParameter, fragment.parameters.length - 1)
    };
  }

  return undefined;
}

function findOpenCallContext(before: string): { prefixText: string; activeParameter: number } | undefined {
  let depth = 0;
  let commas = 0;
  let quote: "'" | '"' | undefined;

  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (quote) {
      if (ch === quote && before[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ")") {
      depth += 1;
    } else if (ch === "(") {
      if (depth === 0) {
        return {
          prefixText: before.slice(0, i),
          activeParameter: commas
        };
      }
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      commas += 1;
    } else if ((ch === "}" || ch === ";") && depth === 0) {
      return undefined;
    }
  }
  return undefined;
}

import { InlayHint, InlayHintKind, Range, TextDocument } from "vscode-languageserver/node";
import { findThymeleafExpressions } from "../../thymeleaf/expressions";
import { findThymeleafAttributes } from "../../thymeleaf/htmlParser";
import { findThymesVars, ProjectIndex } from "../projectIndex";
import {
  getCollectionElementType,
  resolveSimplePropertyChainType,
  splitVariableAssignments
} from "./featureUtils";

export function provideInlayHints(
  document: TextDocument,
  range: Range,
  index: ProjectIndex
): InlayHint[] {
  if (document.languageId !== "html") return [];

  const text = document.getText();
  const startOffset = document.offsetAt(range.start);
  const endOffset = document.offsetAt(range.end);
  const template = index.findTemplateByUri(document.uri);
  const templateName = template?.name ?? "";

  const modelAttributes = new Map(index.modelAttributesForTemplate(templateName, document.uri));
  for (const tv of findThymesVars(text)) {
    modelAttributes.set(tv.id, tv.typeName);
  }

  const hints: InlayHint[] = [];
  for (const attribute of findThymeleafAttributes(text)) {
    if (attribute.valueStart < startOffset || attribute.valueStart > endOffset) continue;

    if (attribute.name === "th:each") {
      const iteration = /^\s*([\w$]+)\s*(?:,\s*[\w$]+\s*)?:\s*([\s\S]+)$/.exec(attribute.value);
      if (!iteration) continue;
      const loopVar = iteration[1];
      const loopVarStart = attribute.valueStart + attribute.value.indexOf(loopVar);
      const sourceExpr = findThymeleafExpressions(iteration[2])
        .find(({ prefix }) => prefix === "$" || prefix === "*");
      if (!sourceExpr) continue;

      let resolvedType: string | undefined;
      if (sourceExpr.body.includes("#numbers.sequence")) {
        resolvedType = "Integer";
      } else {
        const collectionType = resolveSimplePropertyChainType(sourceExpr.body, modelAttributes, index);
        if (collectionType) {
          resolvedType = getCollectionElementType(collectionType);
        }
      }
      if (resolvedType && !isUninformativeType(resolvedType)) {
        hints.push({
          position: document.positionAt(loopVarStart + loopVar.length),
          label: `: ${shortTypeLabel(resolvedType)}`,
          kind: InlayHintKind.Type,
          paddingLeft: false,
          paddingRight: false
        });
      }
    } else if (attribute.name === "th:with") {
      for (const { name: varName, expr: varExpr, nameOffset } of splitVariableAssignments(attribute.value)) {
        const innerExpr = findThymeleafExpressions(varExpr)
          .find(({ prefix }) => prefix === "$" || prefix === "*");
        if (!innerExpr) continue;
        const resolvedType = resolveSimplePropertyChainType(innerExpr.body, modelAttributes, index);
        if (resolvedType && !isUninformativeType(resolvedType)) {
          hints.push({
            position: document.positionAt(attribute.valueStart + nameOffset + varName.length),
            label: `: ${shortTypeLabel(resolvedType)}`,
            kind: InlayHintKind.Type,
            paddingLeft: false,
            paddingRight: false
          });
        }
      }
    }
  }

  return hints;
}

function isUninformativeType(typeName: string): boolean {
  const trimmed = typeName.trim();
  return !trimmed || trimmed === "Object" || trimmed === "java.lang.Object";
}

function shortTypeLabel(typeName: string): string {
  return typeName.replace(/\b(?:[a-z_][\w$]*\.)+([A-Z][\w$]*)/g, "$1");
}

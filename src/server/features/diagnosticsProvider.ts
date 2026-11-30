import {
  CodeAction,
  CodeActionKind,
  Diagnostic,
  DiagnosticSeverity,
  Position,
  Range,
  TextDocument,
  TextEdit
} from "vscode-languageserver/node";
import { HTMX_ATTRIBUTES, THYMELEAF_ATTRIBUTES } from "../../thymeleaf/attributes";
import { JavaClass } from "../javaIndexer";
import {
  findInlineExpressions,
  findThymeleafExpressions,
  findUnclosedAttributeExpressions,
  findUnclosedInlineExpressions,
  findUnclosedLiteralSubstitutions,
  ThymeleafExpression
} from "../../thymeleaf/expressions";
import { findThymeleafAttributes } from "../../thymeleaf/htmlParser";
import { findThymesVars, normalizeTemplateName, ProjectIndex, sameFileUri } from "../projectIndex";
import {
  extractSubPaths,
  findEnclosingLocalVariables,
  rangeAtOffset,
  resolveModelPath,
  routePath
} from "./featureUtils";

const ATTRIBUTE_NAMES = new Set(THYMELEAF_ATTRIBUTES.map(({ name }) => name));
const HTMX_ATTRIBUTE_NAMES = new Set(HTMX_ATTRIBUTES.map(({ name }) => name));

export interface ThymeleafSettings {
  readonly templateLocations: readonly string[];
  readonly codeLens?: {
    readonly enabled: boolean;
  };
  readonly gutterIcons?: {
    readonly enabled: boolean;
  };
  readonly inlayHints?: {
    readonly enabled: boolean;
  };
  readonly validation: {
    readonly unclosedExpressions: boolean;
    readonly unknownAttributes: boolean;
    readonly unknownModelProperties: boolean;
    readonly undefinedVariables?: boolean;
    readonly missingRoutes?: "error" | "warning" | "ignore" | boolean;
  };
}

export const DEFAULT_SETTINGS: ThymeleafSettings = {
  templateLocations: ["src/main/resources/templates"],
  codeLens: {
    enabled: true
  },
  gutterIcons: {
    enabled: true
  },
  inlayHints: {
    enabled: true
  },
  validation: {
    unclosedExpressions: true,
    unknownAttributes: true,
    unknownModelProperties: true,
    undefinedVariables: true,
    missingRoutes: "warning"
  }
};

export function validateDocument(
  document: TextDocument,
  index: ProjectIndex,
  settings: ThymeleafSettings
): Diagnostic[] {
  const text = document.getText();
  const diagnostics: Diagnostic[] = [];

  if (settings.validation.unclosedExpressions) {
    const unclosed = [
      ...findUnclosedAttributeExpressions(text),
      ...findUnclosedInlineExpressions(text),
      ...findUnclosedLiteralSubstitutions(text)
    ];
    for (const item of unclosed) {
      const isLiteral = "isLiteral" in item && Boolean(item.isLiteral);
      diagnostics.push({
        range: rangeAtOffset(text, item.start, item.end),
        severity: DiagnosticSeverity.Error,
        code: isLiteral ? "unclosed-literal-substitution" : "unclosed-expression",
        source: "Thymeleaf",
        message: isLiteral
          ? "Thymeleaf literal substitution is missing a closing '|'."
          : "Thymeleaf expression is missing a closing brace."
      });
    }
  }

  if (settings.validation.unknownAttributes) {
    for (const attribute of findThymeleafAttributes(text)) {
      const name = attribute.name;
      if (isKnownAttribute(name)) continue;
      const suggestion = closestAttribute(name);
      const displayedSuggestion = suggestion && attribute.sourceName.startsWith("data-th-")
        ? `data-th-${suggestion.slice("th:".length)}`
        : suggestion;
      diagnostics.push({
        range: rangeAtOffset(text, attribute.nameStart, attribute.nameEnd),
        severity: DiagnosticSeverity.Warning,
        code: "unknown-attribute",
        source: "Thymeleaf",
        message: `Unknown Thymeleaf attribute '${attribute.sourceName}'.${displayedSuggestion ? ` Did you mean '${displayedSuggestion}'?` : ""}`
      });
    }
  }

  const currentTemplate = index.findTemplateByUri(document.uri);
  const currentTemplateName = currentTemplate?.name ?? "";

  for (const attribute of findThymeleafAttributes(text)) {
    const isLayoutDecorate = attribute.name === "layout:decorate" || attribute.name === "layout:decorator";
    if (!["th:insert", "th:replace", "th:include"].includes(attribute.name) && !isLayoutDecorate) continue;

    if (isLayoutDecorate) {
      const rawValue = attribute.value.trim().replace(/^['"]|['"]$/g, "");
      const exprs = findThymeleafExpressions(attribute.value);
      let targetTemplateName = rawValue;
      let exprRange: Range;

      if (exprs.length > 0 && exprs[0].prefix === "~") {
        const [tpl] = exprs[0].body.split("::", 2).map((p) => p.trim());
        targetTemplateName = tpl;
        exprRange = rangeAtOffset(
          text,
          attribute.valueStart + exprs[0].start,
          attribute.valueStart + exprs[0].end
        );
      } else {
        const [tpl] = rawValue.split("::", 2).map((p) => p.trim());
        targetTemplateName = tpl;
        exprRange = rangeAtOffset(
          text,
          attribute.valueStart,
          attribute.valueStart + attribute.value.length
        );
      }

      if (targetTemplateName && !targetTemplateName.includes("${")) {
        const target = index.findTemplate(targetTemplateName);
        if (!target) {
          diagnostics.push({
            range: exprRange,
            severity: DiagnosticSeverity.Error,
            code: "missing-template",
            source: "Thymeleaf",
            message: `Layout template '${normalizeTemplateName(targetTemplateName)}' was not found in the configured template locations.`
          });
        }
      }
      continue;
    }
    for (const expression of findThymeleafExpressions(attribute.value)) {
      if (expression.prefix !== "~") continue;
      const [templateName, fragmentName] = expression.body.split("::", 2).map((part) => part.trim());
      const target = templateName ? index.findTemplate(templateName) : currentTemplate;
      const expressionRange = rangeAtOffset(
        text,
        attribute.valueStart + expression.start,
        attribute.valueStart + expression.end
      );
      if (!target) {
        diagnostics.push({
          range: expressionRange,
          severity: DiagnosticSeverity.Error,
          code: "missing-template",
          source: "Thymeleaf",
          message: `Template '${normalizeTemplateName(templateName ?? "")}' was not found in the configured template locations.`
        });
        continue;
      }
      const normalizedFragment = fragmentName?.split("(", 1)[0]?.trim();
      const targetFragment = normalizedFragment
        ? target.fragments.find(({ name }) => name === normalizedFragment)
        : undefined;
      if (normalizedFragment && !targetFragment) {
        diagnostics.push({
          range: expressionRange,
          severity: DiagnosticSeverity.Error,
          code: "missing-fragment",
          source: "Thymeleaf",
          message: `Fragment '${normalizedFragment}' was not found in template '${target.name}'.`
        });
      } else if (
        targetFragment?.parameters &&
        fragmentName &&
        fragmentName.includes("(")
      ) {
        const openParen = fragmentName.indexOf("(");
        const closeParen = fragmentName.lastIndexOf(")");
        const argsBody = closeParen > openParen
          ? fragmentName.slice(openParen + 1, closeParen).trim()
          : "";
        const argCount = argsBody ? splitTopLevelArgs(argsBody).length : 0;
        const minArgs = targetFragment.requiredParameterCount ?? targetFragment.parameters.length;
        const maxArgs = targetFragment.parameters.length;
        if (argCount < minArgs || argCount > maxArgs) {
          const expectedLabel = minArgs === maxArgs ? `${maxArgs}` : `${minArgs}..${maxArgs}`;
          diagnostics.push({
            range: expressionRange,
            severity: DiagnosticSeverity.Warning,
            code: "fragment-parameter-mismatch",
            source: "Thymeleaf",
            message: `Fragment '${normalizedFragment}' expects ${expectedLabel} parameter(s), but got ${argCount}.`
          });
        }
      }
    }
  }

  const missingRoutesSetting = settings.validation.missingRoutes ?? "warning";
  const shouldValidateRoutes = missingRoutesSetting !== "ignore" && missingRoutesSetting !== false;

  if (shouldValidateRoutes) {
    const routeSeverity = missingRoutesSetting === "error"
      ? DiagnosticSeverity.Error
      : DiagnosticSeverity.Warning;
    const htmxRouteAttrs = new Set(["hx-get", "hx-post", "hx-put", "hx-delete", "hx-patch"]);

    for (const attribute of findThymeleafAttributes(text)) {
      if (htmxRouteAttrs.has(attribute.name)) {
        const rawRoute = attribute.value.trim();
        if (
          rawRoute.startsWith("/") &&
          !rawRoute.includes("${") &&
          !rawRoute.includes("@{") &&
          !rawRoute.includes("{") &&
          !rawRoute.includes("+") &&
          !index.hasRoute(rawRoute) &&
          index.findStaticFile(rawRoute) === undefined
        ) {
          diagnostics.push({
            range: rangeAtOffset(text, attribute.valueStart, attribute.valueStart + attribute.value.length),
            severity: routeSeverity,
            code: "missing-route",
            source: "Thymeleaf",
            message: `No indexed Spring controller route matches '${rawRoute}'.`
          });
        }
        continue;
      }

      if (attribute.name !== "th:href" && attribute.name !== "th:action" && attribute.name !== "th:src") continue;
      for (const expression of findThymeleafExpressions(attribute.value)) {
        if (expression.prefix !== "@") continue;
        const exprRange = rangeAtOffset(text, attribute.valueStart + expression.start, attribute.valueStart + expression.end);
        const routeValue = routePath(expression.body);
        if (
          routeValue &&
          !routeValue.includes("${") &&
          !routeValue.includes("+") &&
          !routeValue.includes("'")
        ) {
          const pathOnly = expression.body.trim().split("(", 1)[0].trim();
          const pathParams = [...pathOnly.matchAll(/\{([a-zA-Z_$][\w$]*)\}/g)].map((m) => m[1]);
          if (pathParams.length > 0) {
            const parenIdx = expression.body.indexOf("(");
            const paramsSection = parenIdx >= 0 ? expression.body.slice(parenIdx + 1) : "";
            const providedParams = new Set(
              [...paramsSection.matchAll(/(?:^|,)\s*([a-zA-Z_$][\w$]*)\s*=/g)].map((m) => m[1])
            );
            for (const pathParam of pathParams) {
              if (!providedParams.has(pathParam)) {
                diagnostics.push({
                  range: exprRange,
                  severity: DiagnosticSeverity.Warning,
                  code: "missing-route-parameter",
                  source: "Thymeleaf",
                  message: `Route path parameter '{${pathParam}}' is not provided in link parameters.`
                });
              }
            }
          }
        }
        if (
          !routeValue ||
          routeValue.includes("${") ||
          routeValue.includes("+") ||
          routeValue.includes("'") ||
          (attribute.name === "th:href" && !isNavigationalHref(text, attribute.valueStart)) ||
          index.hasRoute(routeValue) ||
          index.findStaticFile(routeValue) !== undefined
        ) continue;
        diagnostics.push({
          range: exprRange,
          severity: routeSeverity,
          code: "missing-route",
          source: "Thymeleaf",
          message: `No indexed Spring controller route matches '${routeValue}'.`
        });
      }
    }
  }

  if (index.hasMessageProperties()) {
    const messageExpressions: { expression: ThymeleafExpression; baseOffset: number }[] = [];
    for (const attribute of findThymeleafAttributes(text)) {
      for (const expression of findThymeleafExpressions(attribute.value)) {
        if (expression.prefix === "#") {
          messageExpressions.push({ expression, baseOffset: attribute.valueStart });
        }
      }
    }
    for (const inline of findInlineExpressions(text)) {
      for (const expression of findThymeleafExpressions(inline.content)) {
        if (expression.prefix === "#") {
          messageExpressions.push({ expression, baseOffset: inline.contentStart });
        }
      }
    }
    for (const { expression, baseOffset } of messageExpressions) {
      const key = expression.body.split("(", 1)[0]?.trim();
      if (key && !index.findMessageProperty(key)) {
        diagnostics.push({
          range: rangeAtOffset(text, baseOffset + expression.start, baseOffset + expression.end),
          severity: DiagnosticSeverity.Warning,
          code: "missing-message-key",
          source: "Thymeleaf",
          message: `Message key '${key}' was not found in message bundles.`
        });
      }
    }
  }

  if (settings.validation.unknownModelProperties || settings.validation.undefinedVariables !== false) {
    diagnostics.push(...validateModelProperties(
      text,
      currentTemplateName,
      index,
      document.uri,
      settings.validation.undefinedVariables !== false,
      settings.validation.unknownModelProperties !== false
    ));
  }
  return diagnostics;
}

function isNavigationalHref(text: string, valueStart: number): boolean {
  const tagStart = text.lastIndexOf("<", valueStart);
  const tagEnd = text.indexOf(">", valueStart);
  if (tagStart < 0 || tagEnd < 0) return false;
  const tagName = /^<\s*([\w:-]+)/.exec(text.slice(tagStart, tagEnd + 1))?.[1].toLowerCase();
  return tagName === "a" || tagName === "area";
}

export function provideCodeActions(
  document: TextDocument,
  range: Range,
  diagnostics: readonly Diagnostic[],
  index: ProjectIndex
): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.code === "unclosed-expression") {
      actions.push({
        title: "Insert missing closing brace",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [document.uri]: [TextEdit.insert(diagnostic.range.end, "}")]
          }
        }
      });
    } else if (diagnostic.code === "unclosed-literal-substitution") {
      actions.push({
        title: "Insert missing closing '|'",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [document.uri]: [TextEdit.insert(diagnostic.range.end, "|")]
          }
        }
      });
    } else if (diagnostic.code === "unknown-attribute") {
      const suggestion = diagnostic.message.match(/Did you mean '([^']+)'/)?.[1];
      if (suggestion && rangesOverlap(diagnostic.range, range)) {
        actions.push({
          title: `Replace with '${suggestion}'`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [document.uri]: [TextEdit.replace(diagnostic.range, suggestion)]
            }
          }
        });
      }
    } else if (diagnostic.code === "unknown-model-property" && rangesOverlap(diagnostic.range, range)) {
      const [, propertyName, typeName] = /Property '([^']+)' was not found on model type '([^']+)'/.exec(
        diagnostic.message
      ) ?? [];
      if (!propertyName || !typeName) continue;
      const suggestion = closestProperty(propertyName, index.propertyNamesForType(typeName));
      if (suggestion) {
        actions.push({
          title: `Replace with '${suggestion}'`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [document.uri]: [TextEdit.replace(diagnostic.range, suggestion)]
            }
          }
        });
      }

      const javaClass = index.findClass(typeName);
      if (javaClass && javaClass.uri.startsWith("file:")) {
        const javaSource = index.getJavaSource(javaClass.uri);
        if (javaSource) {
          const edit = generateAddPropertyEdit(javaSource, javaClass, propertyName);
          if (edit) {
            actions.push({
              title: `Add property '${propertyName}' to ${javaClass.name}.java`,
              kind: CodeActionKind.QuickFix,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [javaClass.uri]: [edit]
                }
              }
            });
          }
        }
      }

      actions.push({
        title: `Add <!--/*@thymesVar id="${propertyName}" type="Object"*/--> directive`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [document.uri]: [
              TextEdit.insert(Position.create(0, 0), `<!--/*@thymesVar id="${propertyName}" type="Object"*/-->\n`)
            ]
          }
        }
      });
    } else if (diagnostic.code === "undefined-variable" && rangesOverlap(diagnostic.range, range)) {
      const match = /Variable '([^']+)' is not defined/.exec(diagnostic.message);
      if (match) {
        const varName = match[1];
        const currentTemplate = index.findTemplateByUri(document.uri);
        const templateName = currentTemplate?.name ?? "";
        const candidates: string[] = [
          ...index.modelAttributesForTemplate(templateName, document.uri).keys(),
          ...findThymesVars(document.getText()).map((v) => v.id),
          ...findEnclosingLocalVariables(document.getText(), document.offsetAt(diagnostic.range.start), new Map(), index).map((v) => v.name)
        ];
        const suggestion = closestProperty(varName, candidates);
        if (suggestion) {
          actions.push({
            title: `Replace with '${suggestion}'`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [document.uri]: [TextEdit.replace(diagnostic.range, suggestion)]
              }
            }
          });
        }
        actions.push({
          title: `Add <!--/*@thymesVar id="${varName}" type="Object"*/--> directive`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [document.uri]: [
                TextEdit.insert(Position.create(0, 0), `<!--/*@thymesVar id="${varName}" type="Object"*/-->\n`)
              ]
            }
          }
        });
      }
    } else if (diagnostic.code === "missing-template" && rangesOverlap(diagnostic.range, range)) {
      const match = /Template '([^']+)' was not found/.exec(diagnostic.message);
      if (match) {
        const templateName = match[1];
        actions.push({
          title: `Create template '${templateName}.html'`,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          command: {
            title: `Create template '${templateName}.html'`,
            command: "thymeleaf.createTemplate",
            arguments: [templateName, document.uri]
          }
        });
      }
    } else if (diagnostic.code === "missing-controller-view" && rangesOverlap(diagnostic.range, range)) {
      const match = /template '([^']+)' does not exist/.exec(diagnostic.message);
      if (match) {
        const templateFile = match[1];
        const templateName = templateFile.replace(/\.html$/i, "");
        actions.push({
          title: `Create template '${templateFile}'`,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          command: {
            title: `Create template '${templateFile}'`,
            command: "thymeleaf.createTemplate",
            arguments: [templateName, document.uri]
          }
        });
      }
    } else if (diagnostic.code === "missing-message-key" && rangesOverlap(diagnostic.range, range)) {
      const match = /Message key '([^']+)' was not found/.exec(diagnostic.message);
      if (match) {
        const key = match[1];
        const allMessages = index.getAllMessageProperties();
        const targetUri = allMessages[0]?.uri;
        if (targetUri) {
          actions.push({
            title: `Create message key '${key}' in message bundle`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [targetUri]: [TextEdit.insert(Position.create(100000, 0), `\n${key}=${key}\n`)]
              }
            }
          });
        }
      }
    } else if (diagnostic.code === "missing-route" && rangesOverlap(diagnostic.range, range)) {
      const match = /No indexed Spring controller route matches '([^']+)'/.exec(diagnostic.message);
      if (match) {
        const route = match[1];
        const currentTemplate = index.findTemplateByUri(document.uri);
        const preferredHandlers = currentTemplate
          ? index.getHandlersForTemplate(currentTemplate.name, document.uri)
          : [];
        const targetHandler = preferredHandlers.find((h) => h.uri.startsWith("file:"))
          ?? index.controllerHandlers.find((h) => h.uri.startsWith("file:"));
        if (targetHandler) {
          const javaSource = index.getJavaSource(targetHandler.uri);
          const closingBrace = javaSource ? javaSource.lastIndexOf("}") : -1;
          if (javaSource && closingBrace >= 0) {
            const insertPos = positionAtOffset(javaSource, closingBrace);
            const methodSlug = route
              .replace(/\{[^}]+\}/g, "")
              .split("/")
              .filter(Boolean)
              .map((seg, i) => {
                const clean = seg.replace(/[^a-zA-Z0-9]/g, "");
                if (!clean) return "";
                return i === 0 ? clean.toLowerCase() : clean[0].toUpperCase() + clean.slice(1).toLowerCase();
              })
              .join("") || "handleRoute";
            const viewName = currentTemplate?.name ?? "index";
            const stub = `\n    @GetMapping("${route}")\n    public String ${methodSlug}() {\n        return "${viewName}";\n    }\n`;
            const controllerName = targetHandler.ownerType.split(".").at(-1) ?? "Controller";
            actions.push({
              title: `Create @GetMapping("${route}") in ${controllerName}.java`,
              kind: CodeActionKind.QuickFix,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [targetHandler.uri]: [TextEdit.insert(insertPos, stub)]
                }
              }
            });
          }
        }
      }
    }
  }

  if (document.languageId === "java") {
    for (const handler of index.controllerHandlers) {
      if (!sameFileUri(handler.uri, document.uri)) continue;
      const viewNames = handler.viewNames && handler.viewNames.length > 0
        ? handler.viewNames
        : handler.viewName ? [handler.viewName] : [];

      for (const viewName of viewNames) {
        const normalized = normalizeTemplateName(viewName);
        if (index.findTemplate(normalized)) continue;

        const target = handler.viewTargets?.find((t) => t.name === viewName);
        const viewLine = target ? target.range.start.line : (handler.viewNameRange?.start.line ?? handler.position.line);
        const handlerLine = handler.position.line;
        const minLine = Math.min(handlerLine, viewLine);
        const maxLine = Math.max(handlerLine, viewLine);
        if (range.start.line >= minLine - 1 && range.start.line <= maxLine + 2) {
          const title = `Create template '${normalized}.html'`;
          if (!actions.some((a) => a.title === title)) {
            actions.push({
              title,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              command: {
                title,
                command: "thymeleaf.createTemplate",
                arguments: [normalized, document.uri]
              }
            });
          }
        }
      }
    }
  }

  if (document.languageId !== "java" && (range.start.line !== range.end.line || range.start.character !== range.end.character)) {
    const selectedText = document.getText(range);
    if (selectedText.trim().length > 0) {
      const fragmentName = "extractedFragment";
      const trimmedText = selectedText.trim();
      const rootMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>/s.exec(trimmedText);
      const rootTag = rootMatch ? rootMatch[1].toLowerCase() : "th:block";
      const replaceText = `<${rootTag} th:replace="~{::${fragmentName}}"></${rootTag}>`;
      const fullText = document.getText();
      const bodyClose = fullText.lastIndexOf("</body>");
      const insertPos = bodyClose >= 0 ? document.positionAt(bodyClose) : document.positionAt(fullText.length);
      const fragmentDef = `\n<${rootTag} th:fragment="${fragmentName}">\n${selectedText}\n</${rootTag}>\n`;

      actions.push({
        title: "Thymeleaf: Extract Fragment",
        kind: CodeActionKind.RefactorExtract,
        edit: {
          changes: {
            [document.uri]: [
              TextEdit.replace(range, replaceText),
              TextEdit.insert(insertPos, fragmentDef)
            ]
          }
        },
        command: {
          title: "Thymeleaf: Extract Fragment",
          command: "thymeleaf.extractFragment",
          arguments: [document.uri, range]
        }
      });
    }
  }

  return actions;
}

export function validateJavaDocument(
  document: TextDocument,
  index: ProjectIndex
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const handler of index.controllerHandlers) {
    if (!sameFileUri(handler.uri, document.uri)) continue;
    if (handler.viewTargets && handler.viewTargets.length > 0) {
      for (const target of handler.viewTargets) {
        const normalized = normalizeTemplateName(target.name);
        if (index.findTemplate(normalized)) continue;
        diagnostics.push({
          range: Range.create(
            Position.create(target.range.start.line, target.range.start.character),
            Position.create(target.range.end.line, target.range.end.character)
          ),
          severity: DiagnosticSeverity.Information,
          code: "missing-controller-view",
          source: "Thymeleaf",
          message: `Thymeleaf template '${normalized}.html' does not exist.`
        });
      }
    } else if (handler.viewName) {
      const normalized = normalizeTemplateName(handler.viewName);
      const targetTemplate = index.findTemplate(normalized);
      if (!targetTemplate) {
        const range = handler.viewNameRange
          ? Range.create(
              Position.create(handler.viewNameRange.start.line, handler.viewNameRange.start.character),
              Position.create(handler.viewNameRange.end.line, handler.viewNameRange.end.character)
            )
          : Range.create(
              Position.create(handler.position.line, 0),
              Position.create(handler.position.line, 100)
            );

        diagnostics.push({
          range,
          severity: DiagnosticSeverity.Information,
          code: "missing-controller-view",
          source: "Thymeleaf",
          message: `Thymeleaf template '${normalized}.html' does not exist.`
        });
      }
    }
  }
  return diagnostics;
}

function validateModelProperties(
  text: string,
  templateName: string,
  index: ProjectIndex,
  templateUri: string,
  checkUndefinedVariables: boolean = true,
  checkUnknownProperties: boolean = true
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const expressionsToCheck: { expression: ThymeleafExpression; baseOffset: number }[] = [];

  for (const attribute of findThymeleafAttributes(text)) {
    for (const expression of findThymeleafExpressions(attribute.value)) {
      expressionsToCheck.push({ expression, baseOffset: attribute.valueStart });
    }
  }

  for (const inline of findInlineExpressions(text)) {
    for (const expression of findThymeleafExpressions(inline.content)) {
      expressionsToCheck.push({ expression, baseOffset: inline.contentStart });
    }
  }

  for (const { expression, baseOffset } of expressionsToCheck) {
    if (!expression.body.trim() || (expression.prefix !== "$" && expression.prefix !== "*")) continue;
    const subPaths = extractSubPaths(expression.body);
    for (const { subPath, offset: subOffset } of subPaths) {
      const resolved = resolveModelPath(
        subPath,
        expression.prefix,
        text,
        baseOffset + expression.start + 2 + subOffset,
        templateName,
        index,
        templateUri
      );
      if (resolved?.missingObjectTarget) {
        const { name, offset } = resolved.missingObjectTarget;
        const propOffset = baseOffset + expression.start + 2 + subOffset + offset;
        diagnostics.push({
          range: rangeAtOffset(text, propOffset, propOffset + name.length),
          severity: DiagnosticSeverity.Warning,
          code: "missing-selection-target",
          source: "Thymeleaf",
          message: `Selection expression '*{${name}}' is used without an enclosing 'th:object' selection target.`
        });
      } else if (checkUndefinedVariables && resolved?.undefinedVariable) {
        const hasProjectControllers = index.controllerHandlers.length > 0;
        const hasModelAttrs = index.modelAttributesForTemplate(templateName, templateUri).size > 0;
        const hasThymesVars = findThymesVars(text).length > 0;
        if (hasProjectControllers || hasModelAttrs || hasThymesVars) {
          const { name, offset } = resolved.undefinedVariable;
          const varOffset = baseOffset + expression.start + 2 + subOffset + offset;
          diagnostics.push({
            range: rangeAtOffset(text, varOffset, varOffset + name.length),
            severity: DiagnosticSeverity.Warning,
            code: "undefined-variable",
            source: "Thymeleaf",
            message: `Variable '${name}' is not defined in the model or enclosing scope.`
          });
        }
      } else if (checkUnknownProperties && resolved?.unresolved) {
        const { name, typeName, offset } = resolved.unresolved;
        const propertyOffset = baseOffset + expression.start + 2 + subOffset + offset;
        diagnostics.push({
          range: rangeAtOffset(text, propertyOffset, propertyOffset + name.length),
          severity: DiagnosticSeverity.Warning,
          code: "unknown-model-property",
          source: "Thymeleaf",
          message: `Property '${name}' was not found on model type '${typeName}'.`
        });
      }
    }
  }
  return diagnostics;
}



function isKnownAttribute(name: string): boolean {
  return ATTRIBUTE_NAMES.has(name) ||
    HTMX_ATTRIBUTE_NAMES.has(name) ||
    name.startsWith("hx-") ||
    name.startsWith("sec:") ||
    name.startsWith("layout:") ||
    name.startsWith("th:lang-") ||
    name.startsWith("th:xml-lang-") ||
    name.startsWith("th:xml:lang-");
}

function closestAttribute(name: string): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  for (const candidate of ATTRIBUTE_NAMES) {
    const distance = levenshtein(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function closestProperty(name: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  let tied = false;
  for (const candidate of candidates) {
    const distance = levenshtein(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
      tied = false;
    } else if (distance === bestDistance) {
      tied = true;
    }
  }
  return tied ? undefined : best;
}

function levenshtein(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1] + 1,
        previous[rightIndex] + 1,
        previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function rangesOverlap(left: Range, right: Range): boolean {
  return left.start.line <= right.end.line && right.start.line <= left.end.line;
}

function generateAddPropertyEdit(
  javaSource: string,
  javaClass: JavaClass,
  propertyName: string
): TextEdit | undefined {
  const classRegex = new RegExp(`\\b(?:class|record)\\s+${javaClass.name}\\b`);
  const match = classRegex.exec(javaSource);
  if (!match) return undefined;

  const openBrace = javaSource.indexOf("{", match.index);
  if (openBrace < 0) return undefined;

  const closeBrace = findMatchingBrace(javaSource, openBrace);
  if (closeBrace < 0) return undefined;

  const headerText = javaSource.slice(Math.max(0, match.index - 300), openBrace);
  const isLombok = /@(Data|Getter|Setter|Value)\b/.test(headerText);
  const capitalized = propertyName.charAt(0).toUpperCase() + propertyName.slice(1);

  const textToInsert = isLombok
    ? `    private String ${propertyName};\n\n`
    : `    private String ${propertyName};\n\n    public String get${capitalized}() {\n        return ${propertyName};\n    }\n\n    public void set${capitalized}(String ${propertyName}) {\n        this.${propertyName} = ${propertyName};\n    }\n\n`;

  const pos = positionAtOffset(javaSource, closeBrace);
  return TextEdit.insert(pos, textToInsert);
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | undefined;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      const eol = text.indexOf("\n", i);
      i = eol < 0 ? text.length : eol;
    } else if (ch === "/" && text[i + 1] === "*") {
      const commentEnd = text.indexOf("*/", i + 2);
      i = commentEnd < 0 ? text.length : commentEnd + 1;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function positionAtOffset(text: string, offset: number): Position {
  const lines = text.slice(0, offset).split("\n");
  const line = lines.length - 1;
  const character = lines[line].length;
  return Position.create(line, character);
}

function splitTopLevelArgs(value: string): string[] {
  const args: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote && value[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      args.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

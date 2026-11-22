import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CompletionItem,
  CompletionItemKind,
  InsertTextFormat,
  Position,
  Range,
  TextDocument,
  TextEdit
} from "vscode-languageserver/node";
import {
  HTMX_ATTRIBUTES,
  HTMX_SWAP_VALUES,
  HTMX_TARGET_VALUES,
  SEC_ATTRIBUTES,
  SEC_AUTHENTICATION_VALUES,
  SEC_AUTHORIZE_ACL_VALUES,
  SEC_AUTHORIZE_SNIPPETS,
  SEC_AUTHORIZE_URL_VALUES,
  THYMELEAF_ATTRIBUTES
} from "../../thymeleaf/attributes";
import {
  getHtmlAttributesForTag,
  TAG_SPECIFIC_HTML_ATTRIBUTES
} from "../../thymeleaf/htmlAttributes";
import {
  findEnclosingExpression,
  findEnclosingLoopVariables,
  findSelectedObjectType,
  resolveModelPath,
  THYMELEAF_EXECUTION_OBJECTS
} from "./featureUtils";
import { findThymesVars, ProjectIndex } from "../projectIndex";

export function provideCompletions(
  document: TextDocument,
  position: Position,
  index: ProjectIndex
): CompletionItem[] {
  const text = document.getText();
  const offset = document.offsetAt(position);
  const linePrefix = text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset);

  const javaNavigationCompletions = provideJavaNavigationCompletions(document, position, index);
  if (javaNavigationCompletions) return javaNavigationCompletions;

  const messageContext = findMessageKeyContext(linePrefix);
  if (messageContext !== undefined) {
    return prioritizeThymeleaf(index.getAllMessageProperties()
      .filter(({ key }) => key.startsWith(messageContext))
      .map(({ key, value, uri }) => {
        let baseName = "";
        try {
          baseName = path.basename(fileURLToPath(uri));
        } catch {
          baseName = "messages.properties";
        }
        return {
          label: key,
          kind: CompletionItemKind.Value,
          detail: value,
          documentation: `Message from ${baseName}`,
          insertText: key
        };
      }));
  }

  const templatePathContext = findTemplatePathContext(linePrefix);
  if (templatePathContext !== undefined) {
    return prioritizeThymeleaf(index.templates
      .filter(({ name }) => name.startsWith(templatePathContext))
      .map(({ name, uri }) => ({
        label: name,
        kind: CompletionItemKind.File,
        detail: uri,
        insertText: name
      })));
  }

  const fragmentContext = findFragmentContext(linePrefix);
  if (fragmentContext) {
    const currentTemplate = index.findTemplateByUri(document.uri);
    const targetTemplate = fragmentContext.templateName
      ? index.findTemplate(fragmentContext.templateName)
      : currentTemplate;
    return prioritizeThymeleaf((targetTemplate?.fragments ?? [])
      .filter(({ name }) => name.startsWith(fragmentContext.prefix))
      .map(({ name }) => ({
        label: name,
        kind: CompletionItemKind.Reference,
        detail: `Fragment in ${targetTemplate?.name ?? "current template"}`,
        insertText: name
      })));
  }

  const lineStartOffset = document.offsetAt(Position.create(position.line, 0));
  const routeContext = findRouteCompletionContext(linePrefix, lineStartOffset);
  if (routeContext !== undefined) {
    const { routePrefix, startOffset, isInsideAtExpr } = routeContext;
    const replaceRange = Range.create(document.positionAt(startOffset), position);
    const lowerPrefix = routePrefix.toLowerCase();

    const matchesRoute = (r: string) => {
      const lower = r.toLowerCase();
      return lowerPrefix === "/" || lower.startsWith(lowerPrefix);
    };

    const securityRoutes = new Set(index.securityRoutePaths);
    const routeItems = [...new Set([
      ...index.controllerHandlers.flatMap(({ routePaths }) => routePaths),
      ...index.securityRoutePaths
    ])]
      .filter(matchesRoute)
      .map((route) => {
        const snippet = generateRouteSnippet(route);
        const insertText = routeContext.isRawUrl
          ? route
          : isInsideAtExpr
            ? snippet.insertText
            : `@{${snippet.insertText}}`;
        const isSecurityRoute = securityRoutes.has(route);
        const hasParams = snippet.hasParams && !routeContext.isRawUrl;
        return {
          label: route,
          kind: CompletionItemKind.Reference,
          detail: hasParams
            ? "Spring route with parameters"
            : isSecurityRoute
              ? "Spring Security route"
              : "Spring controller route",
          documentation: hasParams
            ? `Dynamic route with parameters:\n\`${insertText}\``
            : `Spring ${isSecurityRoute ? "Security" : "controller"} route: \`${route}\``,
          insertText,
          textEdit: TextEdit.replace(replaceRange, insertText),
          insertTextFormat: snippet.isSnippet && !routeContext.isRawUrl ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
          sortText: `0000_0_${route}`
        };
      });

    const staticItems = index.staticFilePaths
      .filter(matchesRoute)
      .map((staticPath) => {
        const insertText = routeContext.isRawUrl || isInsideAtExpr ? staticPath : `@{${staticPath}}`;
        return {
          label: staticPath,
          kind: CompletionItemKind.File,
          detail: "Static asset",
          insertText,
          textEdit: TextEdit.replace(replaceRange, insertText),
          sortText: `0000_1_${staticPath}`
        };
      });

    return prioritizeThymeleaf([...routeItems, ...staticItems]);
  }


  const execMatch = /(#[a-zA-Z]+)\.([a-zA-Z]*)$/.exec(linePrefix);
  if (execMatch) {
    const objName = execMatch[1];
    const prefix = execMatch[2];
    const execObj = THYMELEAF_EXECUTION_OBJECTS[objName];
    if (execObj) {
      const items: CompletionItem[] = [];
      const seenLabels = new Set<string>();

      for (const m of execObj.methods) {
        if (m.name.startsWith(prefix)) {
          seenLabels.add(m.name);
          items.push({
            label: m.name,
            kind: CompletionItemKind.Method,
            detail: m.returnType,
            documentation: m.documentation,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - prefix.length),
                position.line,
                position.character
              ),
              m.name
            )
          });
        }
        const propAlias = getExecutionPropertyAlias(m.name);
        if (propAlias && propAlias.startsWith(prefix) && !seenLabels.has(propAlias)) {
          seenLabels.add(propAlias);
          items.push({
            label: propAlias,
            kind: CompletionItemKind.Property,
            detail: m.returnType,
            documentation: m.documentation ? `${m.documentation} (property access)` : undefined,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - prefix.length),
                position.line,
                position.character
              ),
              propAlias
            )
          });
        }
      }
      return prioritizeThymeleaf(items);
    }
  }

  const hashObjectMatch = /(#[a-zA-Z]*)$/.exec(linePrefix);
  if (hashObjectMatch && !linePrefix.endsWith("}")) {
    const prefix = hashObjectMatch[1];
    return prioritizeThymeleaf(Object.entries(THYMELEAF_EXECUTION_OBJECTS)
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, obj]) => ({
        label: name,
        kind: CompletionItemKind.Class,
        detail: obj.description,
        textEdit: TextEdit.replace(
          Range.create(
            position.line,
            Math.max(0, position.character - prefix.length),
            position.line,
            position.character
          ),
          name
        )
      })));
  }

  const modelPropertyContext = findModelPropertyContext(text, offset, document.uri, index);
  if (modelPropertyContext) {
    const properties = index.getPropertiesForClass(modelPropertyContext.typeName);
    return prioritizeThymeleaf(properties
      .filter(({ name }) => name.startsWith(modelPropertyContext.prefix))
      .map((property) => ({
        label: property.name,
        kind: property.name.endsWith("()") ? CompletionItemKind.Method : CompletionItemKind.Property,
        detail: property.typeName,
        documentation: `Java model property \`${property.name}\``,
        textEdit: TextEdit.replace(
          Range.create(
            position.line,
            Math.max(0, position.character - modelPropertyContext.prefix.length),
            position.line,
            position.character
          ),
          property.name
        )
      })));
  }

  const selectionPropertyContext = findSelectionPropertyContext(text, offset, document.uri, index);
  if (selectionPropertyContext) {
    return prioritizeThymeleaf(index.getPropertiesForClass(selectionPropertyContext.typeName)
      .filter(({ name }) => name.startsWith(selectionPropertyContext.prefix))
      .map((property) => ({
        label: property.name,
        kind: property.name.endsWith("()") ? CompletionItemKind.Method : CompletionItemKind.Property,
        detail: property.typeName,
        documentation: `Java model member \`${property.name}\``,
        textEdit: TextEdit.replace(
          Range.create(
            position.line,
            Math.max(0, position.character - selectionPropertyContext.prefix.length),
            position.line,
            position.character
          ),
          property.name
        )
      })));
  }

  const modelNameContext = findModelNameContext(text, offset, document.uri, index);
  if (modelNameContext) {
    if (modelNameContext.isStaticT) {
      const prefix = modelNameContext.staticPrefix ?? "";
      const classItems: CompletionItem[] = [];
      const seen = new Set<string>();
      for (const cls of index.javaClasses) {
        if (!seen.has(cls.name) && cls.name.startsWith(prefix)) {
          seen.add(cls.name);
          classItems.push({
            label: cls.name,
            kind: CompletionItemKind.Class,
            detail: cls.qualifiedName,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - prefix.length),
                position.line,
                position.character
              ),
              cls.name
            )
          });
        }
        if (cls.qualifiedName !== cls.name && !seen.has(cls.qualifiedName) && cls.qualifiedName.startsWith(prefix)) {
          seen.add(cls.qualifiedName);
          classItems.push({
            label: cls.qualifiedName,
            kind: CompletionItemKind.Class,
            detail: cls.qualifiedName,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - prefix.length),
                position.line,
                position.character
              ),
              cls.qualifiedName
            )
          });
        }
      }
      return prioritizeThymeleaf(classItems);
    }
    const modelAttributes = new Map(
      index.modelAttributesForTemplate(modelNameContext.templateName, document.uri)
    );
    for (const thymesVar of findThymesVars(text)) {
      modelAttributes.set(thymesVar.id, thymesVar.typeName);
    }
    const loopVars = findEnclosingLoopVariables(text, offset, modelAttributes, index);
    for (const v of loopVars) {
      modelAttributes.set(v.name, v.typeName);
    }
    for (const [name] of index.modelAttributeDefinitionsForTemplate(modelNameContext.templateName, document.uri)) {
      if (!modelAttributes.has(name)) {
        modelAttributes.set(name, "java.lang.Object");
      }
    }

    const items: CompletionItem[] = [...modelAttributes]
      .filter(([name]) => name.startsWith(modelNameContext.prefix))
      .map(([name, typeName]) => ({
        label: name,
        kind: CompletionItemKind.Variable,
        detail: typeName,
        textEdit: TextEdit.replace(
          Range.create(
            position.line,
            Math.max(0, position.character - modelNameContext.prefix.length),
            position.line,
            position.character
          ),
          name
        )
      }));

    if (modelNameContext.prefix.startsWith("#") || modelNameContext.prefix === "") {
      for (const [name, obj] of Object.entries(THYMELEAF_EXECUTION_OBJECTS)) {
        if (name.startsWith(modelNameContext.prefix)) {
          items.push({
            label: name,
            kind: CompletionItemKind.Class,
            detail: obj.description,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - modelNameContext.prefix.length),
                position.line,
                position.character
              ),
              name
            )
          });
        }
      }
    }

    if (modelNameContext.prefix.startsWith("@") || modelNameContext.prefix === "") {
      for (const bean of index.springBeans) {
        const beanLabel = `@${bean.name}`;
        if (beanLabel.startsWith(modelNameContext.prefix)) {
          items.push({
            label: beanLabel,
            kind: CompletionItemKind.Class,
            detail: bean.typeName,
            documentation: `Spring Bean \`@${bean.name}\` (${bean.typeName})`,
            textEdit: TextEdit.replace(
              Range.create(
                position.line,
                Math.max(0, position.character - modelNameContext.prefix.length),
                position.line,
                position.character
              ),
              beanLabel
            )
          });
        }
      }
    }

    return prioritizeThymeleaf(items);
  }

  if (isInsideTag(text, offset) && isInsideAttributeValue(text, offset)) {
    const attrValueContext = findAttributeValueContext(text, offset);
    if (attrValueContext === "sec:authorize" || attrValueContext === "sec:authorize-expr") {
      return SEC_AUTHORIZE_SNIPPETS.map(({ label, snippet, detail }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        insertText: snippet,
        insertTextFormat: 2,
        sortText: `0000_0_${label}`
      }));
    }
    if (attrValueContext === "sec:authentication") {
      return SEC_AUTHENTICATION_VALUES.map(({ label, detail }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        sortText: `0000_0_${label}`
      }));
    }
    if (attrValueContext === "sec:authorize-url") {
      return SEC_AUTHORIZE_URL_VALUES.map(({ label, detail }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        sortText: `0000_0_${label}`
      }));
    }
    if (attrValueContext === "sec:authorize-acl") {
      return SEC_AUTHORIZE_ACL_VALUES.map(({ label, detail }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        sortText: `0000_0_${label}`
      }));
    }
    if (attrValueContext === "hx-swap") {
      return HTMX_SWAP_VALUES.map(({ label, detail, documentation }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        documentation,
        sortText: `0000_0_${label}`
      }));
    }
    if (attrValueContext === "hx-target") {
      return HTMX_TARGET_VALUES.map(({ label, detail }) => ({
        label,
        kind: CompletionItemKind.Value,
        detail,
        sortText: `0000_0_${label}`
      }));
    }
  }

  if (isInsideTag(text, offset) && !isInsideAttributeValue(text, offset)) {
    const attributeContext = findAttributeNameContext(text, offset);
    if (!attributeContext) return [];

    const { tagName, prefix, startOffset } = attributeContext;
    const lowerPrefix = prefix.toLowerCase();
    const isDataTh = lowerPrefix.startsWith("data-th-");
    const isDataSec = lowerPrefix.startsWith("data-sec-");
    const isDataHx = lowerPrefix.startsWith("data-hx-");
    const isTh = lowerPrefix.startsWith("th:");
    const isSec = lowerPrefix.startsWith("sec:") || isDataSec;
    const isHx = lowerPrefix.startsWith("hx-") || isDataHx;
    const items: CompletionItem[] = [];

    const thPrefix = isDataTh
      ? `th:${lowerPrefix.slice("data-th-".length)}`
      : lowerPrefix;
    const secPrefix = isDataSec
      ? `sec:${lowerPrefix.slice("data-sec-".length)}`
      : lowerPrefix;

    for (const { name, description, value } of THYMELEAF_ATTRIBUTES) {
      const lowerName = name.toLowerCase();
      const rawName = lowerName.slice("th:".length);

      let matches = false;
      if (isDataTh) {
        matches = lowerName.startsWith(thPrefix);
      } else if (isTh) {
        matches = lowerName.startsWith(lowerPrefix);
      } else {
        matches = lowerName.startsWith(lowerPrefix) || rawName.startsWith(lowerPrefix);
      }

      if (matches) {
        const completionName = isDataTh ? `data-th-${rawName}` : name;
        items.push({
          label: completionName,
          kind: CompletionItemKind.Property,
          detail: value,
          documentation: description,
          textEdit: TextEdit.replace(
            Range.create(document.positionAt(startOffset), position),
            `${completionName}="$1"`
          ),
          insertTextFormat: 2,
          sortText: `0000_0_${completionName}`
        });
      }
    }

    // sec: attribute name completions
    if (isSec) {
      for (const { name, description, value } of SEC_ATTRIBUTES) {
        if (name.toLowerCase().startsWith(secPrefix)) {
          const completionName = isDataSec
            ? `data-sec-${name.slice("sec:".length)}`
            : name;
          items.push({
            label: completionName,
            kind: CompletionItemKind.Property,
            detail: value,
            documentation: description,
            textEdit: TextEdit.replace(
              Range.create(document.positionAt(startOffset), position),
              `${completionName}="$1"`
            ),
            insertTextFormat: 2,
            sortText: `0000_0_${completionName}`
          });
        }
      }
    }

    // hx- attribute name completions
    if (isHx) {
      for (const { name, description, value } of HTMX_ATTRIBUTES) {
        const rawName = name.slice("hx-".length);
        const completionName = isDataHx ? `data-hx-${rawName}` : name;
        if (completionName.toLowerCase().startsWith(lowerPrefix)) {
          items.push({
            label: completionName,
            kind: CompletionItemKind.Property,
            detail: value,
            documentation: description,
            textEdit: TextEdit.replace(
              Range.create(document.positionAt(startOffset), position),
              `${completionName}="$1"`
            ),
            insertTextFormat: 2,
            sortText: `0000_0_${completionName}`
          });
        }
      }
    }

    if (!isTh && !isDataTh && !isSec && !isHx) {
      const htmlAttributes = getHtmlAttributesForTag(tagName);
      const specificAttributes = TAG_SPECIFIC_HTML_ATTRIBUTES[tagName] ?? [];
      const specificNames = new Set(specificAttributes.map((a) => a.name));

      for (const attr of htmlAttributes) {
        if (attr.name.toLowerCase().startsWith(lowerPrefix)) {
          const isSpecific = specificNames.has(attr.name);
          const snippet = attr.isBoolean ? `${attr.name}` : `${attr.name}="$1"`;
          items.push({
            label: attr.name,
            kind: CompletionItemKind.Property,
            detail: isSpecific ? `<${tagName}> HTML attribute` : "HTML attribute",
            documentation: attr.description,
            textEdit: TextEdit.replace(
              Range.create(document.positionAt(startOffset), position),
              snippet
            ),
            insertTextFormat: 2,
            sortText: isSpecific ? `0000_1_${attr.name}` : `0000_2_${attr.name}`
          });
        }
      }

      for (const { name, description, value } of HTMX_ATTRIBUTES) {
        if (name.toLowerCase().startsWith(lowerPrefix)) {
          items.push({
            label: name,
            kind: CompletionItemKind.Property,
            detail: value,
            documentation: description,
            textEdit: TextEdit.replace(
              Range.create(document.positionAt(startOffset), position),
              `${name}="$1"`
            ),
            insertTextFormat: 2,
            sortText: `0000_1_${name}`
          });
        }
      }
    }

    return prioritizeThymeleaf(items);
  }
  return [];
}

export function provideJavaNavigationCompletions(
  document: TextDocument,
  position: Position,
  index: ProjectIndex
): CompletionItem[] | undefined {
  if (document.languageId !== "java") return undefined;
  const text = document.getText();
  const offset = document.offsetAt(position);
  const linePrefix = text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset);
  const navigationContext = findJavaNavigationCompletionContext(linePrefix, position);
  if (!navigationContext) return undefined;

  const { prefix } = navigationContext;
  if (prefix === undefined) {
    return [
      {
        label: "redirect:",
        kind: CompletionItemKind.Keyword,
        detail: "Spring MVC redirect view prefix",
        documentation: "Redirects the response to a URL.",
        textEdit: TextEdit.replace(navigationContext.replaceRange, "redirect:")
      },
      {
        label: "forward:",
        kind: CompletionItemKind.Keyword,
        detail: "Spring MVC forward view prefix",
        documentation: "Forwards the request to a URL on the server.",
        textEdit: TextEdit.replace(navigationContext.replaceRange, "forward:")
      }
    ];
  }

  const securityRoutes = new Set(index.securityRoutePaths);
  const routes = [...new Set([
    ...index.controllerHandlers.flatMap(({ routePaths }) => routePaths),
    ...index.securityRoutePaths
  ])]
    .filter((route) =>
      navigationContext.routePrefix === "/" ||
      route.toLowerCase().startsWith(navigationContext.routePrefix.toLowerCase())
    );
  return routes.map((route) => ({
    label: `${prefix}${route}`,
    kind: CompletionItemKind.Reference,
    detail: securityRoutes.has(route) ? "Spring Security route" : "Spring controller route",
    documentation: `Spring ${securityRoutes.has(route) ? "Security" : "MVC"} ${prefix.slice(0, -1)} to route \`${route}\`.`,
    textEdit: TextEdit.replace(navigationContext.replaceRange, route),
    sortText: `0000_${route}`
  }));
}

interface JavaNavigationCompletionContext {
  readonly prefix: string | undefined;
  readonly routePrefix: string;
  readonly replaceRange: Range;
}

function findJavaNavigationCompletionContext(
  linePrefix: string,
  position: Position
): JavaNavigationCompletionContext | undefined {
  const stringStart = linePrefix.lastIndexOf('"');
  if (stringStart < 0 || linePrefix.slice(stringStart + 1).includes('"')) return undefined;
  const beforeString = linePrefix.slice(0, stringStart);
  if (!/(?:\breturn\s*|\b(?:new\s+ModelAndView|setViewName)\s*\([^)]*)$/.test(beforeString)) {
    return undefined;
  }

  const value = linePrefix.slice(stringStart + 1);
  const fullValueRange = Range.create(
    position.line,
    stringStart + 1,
    position.line,
    position.character
  );
  const prefixes = ["redirect:", "forward:"] as const;
  const matchingPrefix = prefixes.find((prefix) => value.startsWith(prefix));
  if (matchingPrefix) {
    const routePrefix = value.slice(matchingPrefix.length);
    return {
      prefix: matchingPrefix,
      routePrefix: routePrefix.startsWith("/") ? routePrefix : `/${routePrefix}`,
      replaceRange: Range.create(
        position.line,
        stringStart + 1 + matchingPrefix.length,
        position.line,
        position.character
      )
    };
  }

  if (prefixes.some((prefix) => prefix.startsWith(value))) {
    return { prefix: undefined, routePrefix: "", replaceRange: fullValueRange };
  }
  return undefined;
}

function findSelectionPropertyContext(
  text: string,
  offset: number,
  documentUri: string,
  index: ProjectIndex
): { readonly typeName: string; readonly prefix: string } | undefined {
  const template = index.findTemplateByUri(documentUri);
  const expression = findEnclosingExpression(text, offset);
  if (!expression || expression.prefix !== "*") return undefined;
  const bodyStart = expression.start + 2;
  const beforeCursor = expression.body.slice(0, Math.max(0, offset - bodyStart));
  if (beforeCursor.includes(".")) return undefined;

  const modelAttributes = new Map(
    index.modelAttributesForTemplate(template?.name ?? "", documentUri)
  );
  for (const thymesVar of findThymesVars(text)) {
    modelAttributes.set(thymesVar.id, thymesVar.typeName);
  }
  for (const loopVar of findEnclosingLoopVariables(text, offset, modelAttributes, index)) {
    modelAttributes.set(loopVar.name, loopVar.typeName);
  }
  const typeName = findSelectedObjectType(text, expression.start, modelAttributes);
  if (!typeName) return undefined;
  return {
    typeName,
    prefix: /([\w$]*)$/.exec(beforeCursor)?.[1] ?? ""
  };
}

function prioritizeThymeleaf(items: CompletionItem[]): CompletionItem[] {
  return items
    .map((item) => ({
      ...item,
      sortText: item.sortText ?? `0000_${item.label.toLowerCase()}`
    }))
    .sort((left, right) => {
      const sortOrder = (left.sortText ?? "").localeCompare(right.sortText ?? "");
      return sortOrder || left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
    })
    .map((item, index) => ({
      ...item,
      preselect: index === 0
    }));
}

function findModelPropertyContext(
  text: string,
  offset: number,
  documentUri: string,
  index: ProjectIndex
): { typeName: string; prefix: string } | undefined {
  const template = index.findTemplateByUri(documentUri);
  const templateName = template?.name ?? "";
  const expression = findEnclosingExpression(text, offset);
  if (!expression) return undefined;

  const bodyOffset = expression.start + 2;
  const beforeCursor = expression.body.slice(0, Math.max(0, offset - bodyOffset));
  const chainMatch = /((?:T\s*\(\s*[\w$.]+\s*\)|[@#\w$]+)(?:\s*(?:\.|\?\.)\s*[\w$]+(?:\s*\([^()]*\))?)*)\s*(?:\.|\?\.)\s*([\w$]*)$/.exec(beforeCursor);
  if (!chainMatch) return undefined;

  const resolved = resolveModelPath(
    chainMatch[1],
    expression.prefix,
    text,
    expression.start,
    templateName,
    index,
    documentUri
  );
  if (!resolved || resolved.unresolved) return undefined;
  return {
    typeName: resolved.typeName,
    prefix: chainMatch[2]
  };
}

function findModelNameContext(
  text: string,
  offset: number,
  documentUri: string,
  index: ProjectIndex
): { templateName: string; prefix: string; isStaticT?: boolean; staticPrefix?: string } | undefined {
  const template = index.findTemplateByUri(documentUri);
  const templateName = template?.name ?? "";
  const expression = findEnclosingExpression(text, offset);
  if (!expression || expression.prefix !== "$") return undefined;
  const bodyStart = expression.start + 2;
  const beforeCursor = expression.body.slice(0, Math.max(0, offset - bodyStart));
  const tMatch = /T\s*\(\s*([\w$.]*)$/.exec(beforeCursor);
  if (tMatch) {
    return { templateName, prefix: "", isStaticT: true, staticPrefix: tMatch[1] };
  }
  const lastDot = beforeCursor.lastIndexOf(".");
  if (lastDot >= 0) return undefined;
  const match = /([@#\w$]*)$/.exec(beforeCursor);
  return { templateName, prefix: match ? match[1] : beforeCursor.trim() };
}

function findTemplatePathContext(linePrefix: string): string | undefined {
  const marker = linePrefix.lastIndexOf("~{");
  if (marker < 0) return undefined;
  const reference = linePrefix.slice(marker + 2);
  if (reference.includes("::") || reference.includes("}")) return undefined;
  return reference.replace(/^[\s"']*/, "");
}

function findFragmentContext(
  linePrefix: string
): { readonly templateName: string; readonly prefix: string } | undefined {
  const marker = linePrefix.lastIndexOf("~{");
  if (marker < 0) return undefined;
  const reference = linePrefix.slice(marker + 2);
  const separator = reference.indexOf("::");
  if (separator < 0 || reference.includes("}")) return undefined;
  return {
    templateName: reference.slice(0, separator).trim(),
    prefix: reference.slice(separator + 2).trim()
  };
}

interface RouteContextInfo {
  readonly routePrefix: string;
  readonly startOffset: number;
  readonly isInsideAtExpr: boolean;
  readonly isRawUrl?: boolean;
}

function findRouteCompletionContext(
  linePrefix: string,
  lineStartOffset: number
): RouteContextInfo | undefined {
  const atMarker = linePrefix.lastIndexOf("@{");
  if (atMarker >= 0) {
    const afterAt = linePrefix.slice(atMarker + 2);
    if (!afterAt.includes("(")) {
      let braceDepth = 1;
      let closed = false;
      for (let i = 0; i < afterAt.length; i++) {
        if (afterAt[i] === "{") braceDepth++;
        else if (afterAt[i] === "}") {
          braceDepth--;
          if (braceDepth === 0) {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        const routePrefix = afterAt.startsWith("/") ? afterAt : "/" + afterAt;
        return {
          routePrefix,
          startOffset: lineStartOffset + atMarker + 2,
          isInsideAtExpr: true
        };
      }
    }
  }

  // Also support URL attributes where user started typing a slash: th:href="/", th:action="/", hx-get="/"
  const attrMatch = /(?:th:href|th:action|th:src|th:formaction|hx-get|hx-post|hx-put|hx-delete|hx-patch|data-hx-get|data-hx-post|data-hx-put|data-hx-delete|data-hx-patch)\s*=\s*["']([^"']*)$/.exec(linePrefix);
  if (attrMatch) {
    const typed = attrMatch[1];
    const isHtmx = /(?:hx-|data-hx-)/.test(attrMatch[0]);
    if (typed.startsWith("/")) {
      return {
        routePrefix: typed,
        startOffset: lineStartOffset + linePrefix.length - typed.length,
        isInsideAtExpr: isHtmx ? true : false,
        isRawUrl: isHtmx
      };
    }
  }

  return undefined;
}

function generateRouteSnippet(route: string): { insertText: string; isSnippet: boolean; hasParams: boolean } {
  const dynamicSegments = [...route.matchAll(/\{([a-zA-Z_$][\w$]*)\}/g)].map((m) => m[1]);
  if (dynamicSegments.length === 0) {
    return {
      insertText: route,
      isSnippet: false,
      hasParams: false
    };
  }

  const paramsList = dynamicSegments
    .map((paramName, index) => paramName + "=\\${$" + (index + 1) + "}")
    .join(", ");

  return {
    insertText: route + "(" + paramsList + ")",
    isSnippet: true,
    hasParams: true
  };
}


function isInsideTag(text: string, offset: number): boolean {
  const prefix = text.slice(0, offset);
  const open = prefix.lastIndexOf("<");
  return open > prefix.lastIndexOf(">") && !prefix.slice(open).startsWith("<!--");
}

function findAttributeNameContext(
  text: string,
  offset: number
): { readonly tagName: string; readonly prefix: string; readonly startOffset: number } | undefined {
  const tagStart = text.lastIndexOf("<", offset);
  if (tagStart < 0) return undefined;
  const beforeCursor = text.slice(tagStart + 1, offset);
  const tagName = /^[\w:-]+/.exec(beforeCursor)?.[0];
  if (!tagName || beforeCursor.length === tagName.length) return undefined;
  const attributesPrefix = beforeCursor.slice(tagName.length);
  const current = /(?:^|\s)([^\s]*)$/.exec(attributesPrefix);
  if (!current || current.index === undefined) return undefined;
  const prefix = current[1] ?? "";
  return {
    tagName: tagName.toLowerCase(),
    prefix,
    startOffset: offset - prefix.length
  };
}

function isInsideAttributeValue(text: string, offset: number): boolean {
  const tagStart = text.lastIndexOf("<", offset);
  const tagEnd = text.lastIndexOf(">", offset);
  if (tagStart < 0 || tagStart < tagEnd) return false;
  let quote: "'" | '"' | undefined;
  for (let index = tagStart + 1; index < offset; index += 1) {
    const character = text[index];
    if (quote) {
      if (character === quote && text[index - 1] !== "\\") quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    }
  }
  return quote !== undefined;
}

function findMessageKeyContext(linePrefix: string): string | undefined {
  const marker = linePrefix.lastIndexOf("#{");
  if (marker < 0) return undefined;
  const keyPrefix = linePrefix.slice(marker + 2);
  if (keyPrefix.includes("}") || keyPrefix.includes("(")) return undefined;
  return keyPrefix.trim();
}

/**
 * Returns the attribute whose value contains the cursor (canonicalized to th:, sec:, hx-, etc.).
 */
function findAttributeValueContext(text: string, offset: number): string | undefined {
  const tagStart = text.lastIndexOf("<", offset);
  if (tagStart < 0) return undefined;

  let quote: "'" | '"' | undefined;
  let attributeName: string | undefined;
  for (let index = tagStart + 1; index < offset; index += 1) {
    const character = text[index];
    if (quote) {
      if (character === quote && text[index - 1] !== "\\") {
        quote = undefined;
        attributeName = undefined;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "=") {
      let nameEnd = index;
      while (nameEnd > tagStart && /\s/.test(text[nameEnd - 1])) nameEnd -= 1;
      let nameStart = nameEnd;
      while (nameStart > tagStart && /[\w:-]/.test(text[nameStart - 1])) nameStart -= 1;
      attributeName = text.slice(nameStart, nameEnd).toLowerCase();
    }
  }

  if (!quote || !attributeName) return undefined;
  if (attributeName.startsWith("data-sec-")) {
    return `sec:${attributeName.slice("data-sec-".length)}`;
  }
  if (attributeName.startsWith("data-hx-")) {
    return `hx-${attributeName.slice("data-hx-".length)}`;
  }
  return attributeName;
}

function getExecutionPropertyAlias(methodName: string): string | undefined {
  if (methodName.endsWith("()")) {
    const raw = methodName.slice(0, -2);
    if (raw.startsWith("get") && raw.length > 3 && raw[3] === raw[3].toUpperCase()) {
      return raw[3].toLowerCase() + raw.slice(4);
    }
    if (raw.startsWith("is") && raw.length > 2 && raw[2] === raw[2].toUpperCase()) {
      return raw[2].toLowerCase() + raw.slice(3);
    }
  }
  return undefined;
}

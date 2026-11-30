import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ControllerHandler,
  JavaInferredVariableType,
  JavaVariableReference,
  inferModelExpressionType,
  indexJavaSources,
  JavaClass,
  JavaMethodSignature,
  JavaProperty,
  JavaTypeReference,
  ParsedJavaSource,
  SourcePosition,
  SpringBeanInfo,
  substituteTypeParameters
} from "./javaIndexer";
import { findThymeleafAttributes } from "../thymeleaf/htmlParser";

export interface IndexedFragment {
  readonly name: string;
  readonly position: SourcePosition;
  readonly parameters?: readonly string[];
  readonly requiredParameterCount?: number;
}

export interface IndexedThymesVar {
  readonly id: string;
  readonly typeName: string;
  readonly position: SourcePosition;
  readonly typePosition: SourcePosition;
  readonly rawTypeName: string;
}

export interface IndexedMessageProperty {
  readonly key: string;
  readonly value: string;
  readonly uri: string;
  readonly position: SourcePosition;
}

export interface IndexedTemplate {
  readonly name: string;
  readonly uri: string;
  readonly fragments: readonly IndexedFragment[];
  readonly thymesVars: readonly IndexedThymesVar[];
  readonly content: string;
}

export interface CompilerJavaType {
  readonly alias: string;
  readonly name: string;
  readonly uri: string;
  readonly position: SourcePosition;
  readonly superClassName?: string;
  readonly superTypeNames?: readonly string[];
  readonly typeParameters?: readonly string[];
  readonly properties: readonly {
    readonly name: string;
    readonly typeName: string;
    readonly position: SourcePosition;
  }[];
  readonly methods: readonly {
    readonly name: string;
    readonly returnType: string;
    readonly position?: SourcePosition;
    readonly parameterCount?: number;
  }[];
}

const EXCLUDED_DIRECTORIES = new Set([
  ".angular", ".git", ".gradle", ".idea", ".next", ".turbo", ".vscode",
  "bin", "build", "coverage", "dist", "node_modules", "out", "target", "vendor"
]);
const DEFAULT_TEMPLATE_LOCATIONS = ["src/main/resources/templates"];
const DEFAULT_STATIC_LOCATIONS = [
  "src/main/resources/static",
  "src/main/resources/public",
  "src/main/resources/resources",
  "src/main/resources/META-INF/resources"
];

export class ProjectIndex {
  private templateByName = new Map<string, IndexedTemplate>();
  private templateByUri = new Map<string, IndexedTemplate>();
  private openTemplateOverrides = new Map<string, IndexedTemplate>();
  private ambiguousTemplateNames = new Set<string>();
  private classesByName = new Map<string, JavaClass>();
  private ambiguousClassNames = new Set<string>();
  private workspacePaths: string[] = [];
  private messagesByKey = new Map<string, IndexedMessageProperty[]>();
  private sourceHandlers: readonly ControllerHandler[] = [];
  private handlers: readonly ControllerHandler[] = [];
  private securityRoutes: readonly string[] = [];
  private typeReferences: readonly JavaTypeReference[] = [];
  private compilerTypes = new Map<string, JavaClass>();
  private ambiguousCompilerAliases = new Set<string>();
  private staticFiles = new Map<string, { uri: string; path: string }>();
  private globalModelAttributes = new Map<string, string>();
  private globalModelAttributePositions = new Map<string, { readonly uri: string; readonly position: SourcePosition }>();
  private springBeansByName = new Map<string, SpringBeanInfo>();
  private inferredVariableTypes = new Map<string, string>();
  private javaSourceCache = new Map<string, { readonly content: string; readonly mtimeMs?: number; readonly parsed: ParsedJavaSource }>();
  private templateCache = new Map<string, { readonly content: string; readonly mtimeMs?: number; readonly template: IndexedTemplate }>();
  private propertiesCache = new Map<string, { readonly content: string; readonly mtimeMs?: number; readonly properties: readonly IndexedMessageProperty[] }>();

  public get templates(): readonly IndexedTemplate[] {
    return [...this.templateByUri.values()].map((template) =>
      this.openTemplateOverrides.get(fileUriKey(template.uri) ?? "") ?? template
    );
  }

  public get javaClasses(): readonly JavaClass[] {
    return [...new Set([...this.classesByName.values(), ...this.compilerTypes.values()])];
  }

  public get unresolvedJavaTypeReferences(): readonly JavaTypeReference[] {
    return this.typeReferences.filter(({ typeName }) => !this.findClass(typeName));
  }

  public get javaTypeReferences(): readonly JavaTypeReference[] {
    return this.typeReferences;
  }

  public get javaVariableReferences(): readonly JavaVariableReference[] {
    return this.sourceHandlers.flatMap((handler) => {
      const modelVariables = new Set(
        [...handler.modelAttributeExpressions.values()]
          .map(({ localVariableName }) => localVariableName)
          .filter((name): name is string => name !== undefined)
      );
      return [...(handler.localVariablePositions ?? [])]
        .filter(([name]) => modelVariables.has(name) && handler.localTypes?.get(name) === "var")
        .map(([name, position]) => ({ uri: handler.uri, name, position }));
    });
  }

  public addInferredJavaVariableTypes(types: readonly JavaInferredVariableType[]): void {
    const currentReferences = new Set(this.javaVariableReferences.map(variableReferenceKey));
    for (const { uri, position, name, typeName } of types) {
      const reference = { uri, position, name };
      if (currentReferences.has(variableReferenceKey(reference)) && typeName.trim()) {
        this.inferredVariableTypes.set(variableReferenceKey(reference), typeName);
      }
    }
    this.refreshHandlerModelTypes();
  }

  public addCompilerJavaTypes(types: readonly CompilerJavaType[]): void {
    for (const type of types) {
      const sourceClass = this.classesByName.get(type.name) ?? this.classesByName.get(type.alias);
      const properties = new Map<string, JavaProperty>(sourceClass?.properties);
      for (const property of type.properties) {
        properties.set(property.name, {
          ...property,
          uri: type.uri,
          renameable: true
        });
      }
      const methodReturns = new Map<string, Set<string>>();
      for (const method of type.methods) {
        const returns = methodReturns.get(method.name) ?? new Set<string>();
        returns.add(method.returnType);
        methodReturns.set(method.name, returns);
      }
      const methodReturnTypes = new Map<string, string>(sourceClass?.methodReturnTypes);
      const methodSignatures = new Map<string, JavaMethodSignature[]>(
        [...(sourceClass?.methodSignatures ?? new Map())]
          .map(([name, signatures]) => [name, [...signatures]])
      );
      for (const method of type.methods) {
        const signatures = methodSignatures.get(method.name) ?? [];
        signatures.push({
          typeName: method.returnType,
          ...(method.parameterCount !== undefined && { parameterCount: method.parameterCount })
        });
        methodSignatures.set(method.name, signatures);
        const returns = methodReturns.get(method.name);
        if (!returns || returns.size !== 1) continue;
        methodReturnTypes.set(method.name, method.returnType);
        const propertyName = getterPropertyName(method.name, method.returnType);
        if (!propertyName || properties.has(propertyName) || !method.position) continue;
        properties.set(propertyName, {
          name: propertyName,
          typeName: method.returnType,
          uri: type.uri,
          position: method.position,
          renameable: false,
          ...(method.parameterCount !== undefined && { parameterCount: method.parameterCount })
        });
      }
      const methodDefinitions = new Map<string, JavaProperty>(sourceClass?.methodDefinitions);
      const methodsByName = new Map<string, NonNullable<CompilerJavaType["methods"][number]>[]>();
      for (const method of type.methods) {
        if (!method.position) continue;
        const candidates = methodsByName.get(method.name) ?? [];
        candidates.push(method);
        methodsByName.set(method.name, candidates);
      }
      for (const [name, candidates] of methodsByName) {
        const uniquePositions = new Set(candidates.map(({ position }) =>
          `${position?.line}:${position?.character}`
        ));
        const [method] = candidates;
        if (uniquePositions.size !== 1 || !method?.position) continue;
        methodDefinitions.set(name, {
          name,
          typeName: method.returnType,
          uri: type.uri,
          position: method.position,
          renameable: false
        });
      }
      const javaClass: JavaClass = {
        name: sourceClass?.name ?? type.name,
        qualifiedName: sourceClass?.qualifiedName ?? type.name,
        uri: type.uri,
        position: type.position,
        properties,
        methodReturnTypes,
        methodDefinitions,
        methodSignatures,
        ...((type.typeParameters ?? sourceClass?.typeParameters) && {
          typeParameters: type.typeParameters ?? sourceClass?.typeParameters
        }),
        ...((type.superClassName ?? sourceClass?.superClassName) && {
          superClassName: type.superClassName ?? sourceClass?.superClassName
        }),
        ...((type.superTypeNames ?? sourceClass?.superTypeNames) && {
          superTypeNames: type.superTypeNames ?? sourceClass?.superTypeNames
        })
      };
      this.registerCompilerTypeAlias(type.name, javaClass);
      this.registerCompilerTypeAlias(type.alias, javaClass);
    }
    this.refreshHandlerModelTypes();
  }

  public clearCompilerJavaTypes(): void {
    this.compilerTypes.clear();
    this.ambiguousCompilerAliases.clear();
    this.refreshHandlerModelTypes();
  }

  public async refresh(
    workspaceUris: readonly string[],
    templateLocations: readonly string[] = DEFAULT_TEMPLATE_LOCATIONS,
    openDocuments: ReadonlyMap<string, string> = new Map()
  ): Promise<void> {
    const templateByName = new Map<string, IndexedTemplate>();
    const templateByUri = new Map<string, IndexedTemplate>();
    const ambiguousTemplateNames = new Set<string>();
    const javaSourcesByWorkspace: Map<string, string>[] = [];
    const messagesByKey = new Map<string, IndexedMessageProperty[]>();
    const normalizedOpenDocuments = new Map<string, string>();
    const staticFiles = new Map<string, { uri: string; path: string }>();
    for (const [uri, content] of openDocuments) {
      const key = fileUriKey(uri);
      if (key) normalizedOpenDocuments.set(key, content);
    }

    const currentJavaMtimes = new Map<string, number | undefined>();
    for (const workspaceUri of workspaceUris) {
      const workspacePath = fileURLToPath(workspaceUri);
      const javaSources = new Map<string, string>();
      javaSourcesByWorkspace.push(javaSources);
      const javaFiles = await findFiles(workspacePath, ".java");
      for (const javaFile of javaFiles) {
        const cached = this.javaSourceCache.get(javaFile);
        const { content, mtimeMs } = await readFileWithMtime(javaFile, normalizedOpenDocuments, cached);
        javaSources.set(javaFile, content);
        currentJavaMtimes.set(javaFile, mtimeMs);
      }

      const detectedLocations = new Set(templateLocations);
      for (const propertyFile of await findFiles(workspacePath, ".properties")) {
        const fileUri = pathToFileURL(propertyFile).toString();
        let cached = this.propertiesCache.get(propertyFile);
        const { content, mtimeMs, changed } = await readFileWithMtime(propertyFile, normalizedOpenDocuments, cached);
        if (!cached || changed) {
          cached = { content, mtimeMs, properties: parsePropertiesFile(content, fileUri) };
          this.propertiesCache.set(propertyFile, cached);
        }
        if (path.basename(propertyFile).startsWith("application")) {
          const prefixProp = cached.properties.find((p) => p.key === "spring.thymeleaf.prefix");
          if (prefixProp) {
            const resolved = resolveSpringThymeleafPrefix(prefixProp.value);
            if (resolved) detectedLocations.add(resolved);
          }
        }
        for (const item of cached.properties) {
          const list = messagesByKey.get(item.key) ?? [];
          list.push(item);
          messagesByKey.set(item.key, list);
        }
      }

      for (const yamlName of ["application.yml", "application.yaml"]) {
        const yamlPath = path.join(workspacePath, "src", "main", "resources", yamlName);
        try {
          const yamlContent = normalizedOpenDocuments.get(fileUriKey(pathToFileURL(yamlPath).toString()) ?? "")
            ?? await readFile(yamlPath, "utf8");
          const prefixMatch = /^\s*thymeleaf\s*:[\s\S]*?^\s*prefix\s*:\s*['"]?([^\s'"#]+)['"]?/m.exec(yamlContent);
          if (prefixMatch?.[1]) {
            const resolved = resolveSpringThymeleafPrefix(prefixMatch[1]);
            if (resolved) detectedLocations.add(resolved);
          }
        } catch {
          // No YAML config at this path
        }
      }

      for (const configuredLocation of detectedLocations) {
        const relativeLocation = configuredLocation.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
        if (!relativeLocation) continue;
        const templateRoot = path.resolve(workspacePath, relativeLocation);
        if (!isWithin(workspacePath, templateRoot)) continue;

        for (const templatePath of await findFiles(templateRoot, ".html")) {
          const name = toPosix(path.relative(templateRoot, templatePath)).replace(/\.html$/i, "");
          let cached = this.templateCache.get(templatePath);
          const { content, mtimeMs, changed } = await readFileWithMtime(templatePath, normalizedOpenDocuments, cached);
          if (!cached || changed) {
            cached = {
              content,
              mtimeMs,
              template: {
                name,
                uri: pathToFileURL(templatePath).toString(),
                fragments: findFragments(content),
                thymesVars: findThymesVars(content),
                content
              }
            };
            this.templateCache.set(templatePath, cached);
          }
          const template = cached.template;
          if (!ambiguousTemplateNames.has(name) && templateByName.has(name)) {
            templateByName.delete(name);
            ambiguousTemplateNames.add(name);
          } else if (!ambiguousTemplateNames.has(name)) {
            templateByName.set(name, template);
          }
          const uriKey = fileUriKey(template.uri);
          if (uriKey) templateByUri.set(uriKey, template);
        }
      }

      for (const staticLocation of DEFAULT_STATIC_LOCATIONS) {
        const staticRoot = path.resolve(workspacePath, staticLocation);
        if (!isWithin(workspacePath, staticRoot)) continue;
        for (const filePath of await findFiles(staticRoot, "")) {
          const rel = toPosix(path.relative(staticRoot, filePath));
          const route = rel.startsWith("/") ? rel : `/${rel}`;
          staticFiles.set(route, { uri: pathToFileURL(filePath).toString(), path: route });
          staticFiles.set(route.toLowerCase(), { uri: pathToFileURL(filePath).toString(), path: route });
        }
      }
    }

    const javaIndexes = javaSourcesByWorkspace.map((javaSources) => indexJavaSources(javaSources, this.javaSourceCache));
    for (const [filePath, mtimeMs] of currentJavaMtimes) {
      const entry = this.javaSourceCache.get(filePath);
      if (entry) {
        this.javaSourceCache.set(filePath, { ...entry, mtimeMs });
      }
    }
    const javaClasses = javaIndexes.flatMap(({ classes }) => classes);
    const classesByName = new Map<string, JavaClass>();
    const ambiguousClassNames = new Set<string>();
    for (const javaClass of javaClasses) {
      const existing = classesByName.get(javaClass.name);
      if (existing && existing.uri !== javaClass.uri) {
        classesByName.delete(javaClass.name);
        ambiguousClassNames.add(javaClass.name);
      } else if (!ambiguousClassNames.has(javaClass.name)) {
        classesByName.set(javaClass.name, javaClass);
      }
      classesByName.set(javaClass.qualifiedName, javaClass);
    }

    this.templateByName = templateByName;
    this.templateByUri = templateByUri;
    this.openTemplateOverrides.clear();
    this.ambiguousTemplateNames = ambiguousTemplateNames;
    this.classesByName = classesByName;
    this.ambiguousClassNames = ambiguousClassNames;
    this.workspacePaths = workspaceUris.map((workspaceUri) =>
      path.resolve(fileURLToPath(workspaceUri))
    );
    this.messagesByKey = messagesByKey;
    this.sourceHandlers = javaIndexes.flatMap(({ handlers }) => handlers);
    this.handlers = this.sourceHandlers;
    this.securityRoutes = [...new Set(javaIndexes.flatMap(({ securityRoutes }) => securityRoutes))];
    this.typeReferences = javaIndexes.flatMap(({ typeReferences }) => typeReferences);
    const validVarKeys = new Set(this.javaVariableReferences.map(variableReferenceKey));
    for (const key of this.inferredVariableTypes.keys()) {
      if (!validVarKeys.has(key)) this.inferredVariableTypes.delete(key);
    }
    this.staticFiles = staticFiles;

    const globalModelAttributes = new Map<string, string>();
    const globalModelAttributePositions = new Map<string, { uri: string; position: SourcePosition }>();
    const springBeansByName = new Map<string, SpringBeanInfo>();
    for (const idx of javaIndexes) {
      for (const [k, v] of idx.globalModelAttributes) globalModelAttributes.set(k, v);
      for (const [k, v] of idx.globalModelAttributePositions) globalModelAttributePositions.set(k, v);
      for (const bean of idx.springBeans) springBeansByName.set(bean.name, bean);
    }
    this.globalModelAttributes = globalModelAttributes;
    this.globalModelAttributePositions = globalModelAttributePositions;
    this.springBeansByName = springBeansByName;
    if (this.inferredVariableTypes.size > 0) {
      this.refreshHandlerModelTypes();
    }
  }

  public findSpringBean(name: string): SpringBeanInfo | undefined {
    return this.springBeansByName.get(name);
  }

  public get springBeans(): readonly SpringBeanInfo[] {
    return [...this.springBeansByName.values()];
  }

  public findStaticFile(routePath: string): { uri: string; path: string } | undefined {
    const normalized = routePath.split("?")[0].split("#")[0].trim();
    const clean = normalized.startsWith("/") ? normalized : `/${normalized}`;
    return this.staticFiles.get(clean) ?? this.staticFiles.get(clean.toLowerCase());
  }

  public get staticFilePaths(): readonly string[] {
    return [...new Set([...this.staticFiles.values()].map((f) => f.path))];
  }

  public findTemplate(name: string): IndexedTemplate | undefined {
    const normalizedName = normalizeTemplateName(name);
    if (this.ambiguousTemplateNames.has(normalizedName)) return undefined;
    const template = this.templateByName.get(normalizedName);
    return template
      ? this.openTemplateOverrides.get(fileUriKey(template.uri) ?? "") ?? template
      : undefined;
  }

  public findTemplateByUri(uri: string): IndexedTemplate | undefined {
    const key = fileUriKey(uri);
    return key
      ? this.openTemplateOverrides.get(key) ?? this.templateByUri.get(key)
      : undefined;
  }

  public updateOpenTemplate(uri: string, content: string): boolean {
    const key = fileUriKey(uri);
    const template = key ? this.findTemplateByUri(uri) : undefined;
    if (!key || !template) return false;
    this.openTemplateOverrides.set(key, {
      ...template,
      content,
      fragments: findFragments(content),
      thymesVars: findThymesVars(content)
    });
    return true;
  }

  public closeOpenTemplate(uri: string): void {
    const key = fileUriKey(uri);
    if (key) this.openTemplateOverrides.delete(key);
  }

  public getHandlersForTemplate(
    templateName: string,
    templateUri?: string
  ): readonly ControllerHandler[] {
    const normalizedName = normalizeTemplateName(templateName);
    const workspaceRoot = templateUri ? this.workspaceRootForUri(templateUri) : undefined;
    return this.handlers.filter(({ uri, viewName, viewNames }) => {
      const matchesViewName = viewName !== undefined && normalizeTemplateName(viewName) === normalizedName;
      const matchesViewNames = viewNames !== undefined && viewNames.some((v) => normalizeTemplateName(v) === normalizedName);
      return (matchesViewName || matchesViewNames) &&
        (!workspaceRoot || this.workspaceRootForUri(uri) === workspaceRoot);
    });
  }

  public findHandlersForRoute(routePath: string): readonly ControllerHandler[] {
    return this.handlers.filter(({ routePaths }) =>
      routePaths.some((candidate) => routeMatches(candidate, routePath))
    );
  }

  public hasRoute(routePath: string): boolean {
    return this.findHandlersForRoute(routePath).length > 0 ||
      this.securityRoutes.some((candidate) => routeMatches(candidate, routePath));
  }

  public get securityRoutePaths(): readonly string[] {
    return this.securityRoutes;
  }

  public findClass(typeName: string): JavaClass | undefined {
    const rawType = typeName.replace(/<.*>$/, "").trim();
    if (rawType.includes(".")) {
      return this.classesByName.get(rawType) ?? this.compilerTypes.get(rawType);
    }
    if (this.ambiguousClassNames.has(rawType)) return undefined;
    if (this.ambiguousCompilerAliases.has(rawType)) return undefined;
    return this.compilerTypes.get(rawType) ?? this.classesByName.get(rawType);
  }

  public getJavaSource(uri: string): string | undefined {
    try {
      const filePath = path.resolve(fileURLToPath(uri));
      const entry = this.javaSourceCache.get(filePath);
      if (entry) return entry.content;
      return readFileSync(filePath, "utf8");
    } catch {
      return undefined;
    }
  }

  public propertyNamesForType(typeName: string): readonly string[] {
    return this.getPropertiesForClass(typeName).map(({ name }) => name);
  }

  public findProperty(typeName: string, propertyName: string): JavaProperty | undefined {
    const cleanProp = propertyName.replace(/\(\)$/, "");
    const property = this.findInheritedProperty(typeName, propertyName, cleanProp, new Set());
    if (property) return property;

    const baseType = typeName.replace(/<.*>$/, "").split(".").at(-1) ?? typeName;
    const builtins = BUILTIN_TYPE_PROPERTIES.get(baseType);
    if (builtins) {
      const found = builtins.find(
        (p) => p.name === propertyName || p.name.replace(/\(\)$/, "") === cleanProp
      );
      if (found) return found;
    }
    return undefined;
  }

  public findMethodReturnType(typeName: string, methodName: string): string | undefined {
    const cleanMethodName = methodName.replace(/\(\)$/, "");
    const returnType = this.findInheritedMethodReturnType(typeName, cleanMethodName, new Set());
    if (returnType) return returnType;

    const baseType = typeName.replace(/<.*>$/, "").split(".").at(-1) ?? typeName;
    return BUILTIN_TYPE_PROPERTIES.get(baseType)
      ?.find(({ name }) => name === cleanMethodName || name.startsWith(`${cleanMethodName}(`))
      ?.typeName;
  }

  public findMethodDefinition(typeName: string, methodName: string): JavaProperty | undefined {
    return this.findInheritedMethodDefinition(typeName, methodName.replace(/\(\)$/, ""), new Set());
  }

  public getPropertiesForClass(typeName: string): readonly JavaProperty[] {
    const properties = new Map<string, JavaProperty>();
    this.collectInheritedProperties(typeName, properties, new Set());
    this.collectInheritedMethods(typeName, properties, new Set());

    const baseType = typeName.replace(/<.*>$/, "").split(".").at(-1) ?? typeName;
    const builtins = BUILTIN_TYPE_PROPERTIES.get(baseType);
    if (builtins) {
      for (const prop of builtins) {
        if (!properties.has(prop.name)) properties.set(prop.name, prop);
      }
    }
    return [...properties.values()];
  }

  public findMessageProperty(key: string): IndexedMessageProperty | undefined {
    return this.messagesByKey.get(key)?.[0];
  }

  public getAllMessageProperties(): readonly IndexedMessageProperty[] {
    const seen = new Set<string>();
    const results: IndexedMessageProperty[] = [];
    for (const list of this.messagesByKey.values()) {
      for (const item of list) {
        if (!seen.has(item.key)) {
          seen.add(item.key);
          results.push(item);
        }
      }
    }
    return results;
  }

  public hasMessageProperties(): boolean {
    return this.messagesByKey.size > 0;
  }

  public modelAttributesForTemplate(
    templateName: string,
    templateUri?: string
  ): ReadonlyMap<string, string> {
    const attributes = new Map<string, string>();
    const handlerTypes = new Map<string, Set<string>>();
    const template = templateUri ? this.findTemplateByUri(templateUri) : this.findTemplate(templateName);
    for (const handler of this.getHandlersForTemplate(templateName, templateUri)) {
      for (const [name, typeName] of handler.modelAttributes) {
        const types = handlerTypes.get(name) ?? new Set<string>();
        types.add(typeName);
        handlerTypes.set(name, types);
      }
    }
    for (const [name, types] of handlerTypes) {
      const [typeName] = types;
      if (types.size === 1 && typeName) attributes.set(name, typeName);
    }
    for (const [name, typeName] of this.globalModelAttributes) {
      attributes.set(name, typeName);
    }
    if (template) {
      for (const thymesVar of template.thymesVars) {
        attributes.set(thymesVar.id, thymesVar.typeName);
      }
    }
    return attributes;
  }

  public modelAttributeDefinitionsForTemplate(
    templateName: string,
    templateUri?: string
  ): ReadonlyMap<string, { readonly uri: string; readonly position: SourcePosition }> {
    const definitions = new Map<string, { readonly uri: string; readonly position: SourcePosition }>();
    const handlerDefinitions = new Map<
      string,
      Map<string, { readonly uri: string; readonly position: SourcePosition }>
    >();
    const template = templateUri ? this.findTemplateByUri(templateUri) : this.findTemplate(templateName);
    for (const [name, def] of this.globalModelAttributePositions) {
      definitions.set(name, def);
    }
    if (template) {
      for (const thymesVar of template.thymesVars) {
        definitions.set(thymesVar.id, { uri: template.uri, position: thymesVar.position });
      }
    }
    for (const handler of this.getHandlersForTemplate(templateName, templateUri)) {
      for (const [name, position] of handler.modelAttributePositions) {
        const definitionKey = `${handler.uri}:${position.line}:${position.character}`;
        const candidates = handlerDefinitions.get(name) ?? new Map();
        candidates.set(definitionKey, { uri: handler.uri, position });
        handlerDefinitions.set(name, candidates);
      }
    }
    for (const [name, candidates] of handlerDefinitions) {
      if (candidates.size === 1) {
        const [definition] = candidates.values();
        if (definition) definitions.set(name, definition);
      }
    }
    return definitions;
  }

  public get controllerHandlers(): readonly ControllerHandler[] {
    return this.handlers;
  }

  private workspaceRootForUri(uri: string): string | undefined {
    try {
      const filePath = path.resolve(fileURLToPath(uri));
      return this.workspacePaths
        .filter((workspacePath) => isWithin(workspacePath, filePath))
        .sort((left, right) => right.length - left.length)[0];
    } catch {
      return undefined;
    }
  }

  private registerCompilerTypeAlias(alias: string, javaClass: JavaClass): void {
    if (this.ambiguousCompilerAliases.has(alias)) return;
    const existing = this.compilerTypes.get(alias);
    if (existing && (existing.uri !== javaClass.uri || existing.name !== javaClass.name)) {
      this.compilerTypes.delete(alias);
      this.ambiguousCompilerAliases.add(alias);
      return;
    }
    this.compilerTypes.set(alias, javaClass);
  }

  private refreshHandlerModelTypes(): void {
    const classesByName = new Map<string, JavaClass>();
    for (const javaClass of [...this.classesByName.values(), ...this.compilerTypes.values()]) {
      classesByName.set(javaClass.name, javaClass);
      classesByName.set(javaClass.qualifiedName, javaClass);
    }
    this.handlers = this.sourceHandlers.map((handler) => {
      const modelAttributes = new Map(handler.modelAttributes);
      const localTypes = new Map(handler.localTypes);
      for (const [name, position] of handler.localVariablePositions ?? []) {
        const typeName = this.inferredVariableTypes.get(
          variableReferenceKey({ uri: handler.uri, position, name })
        );
        if (typeName) localTypes.set(name, typeName);
      }
      const resolvedHandler = { ...handler, localTypes };
      for (const [attributeName, modelExpression] of handler.modelAttributeExpressions) {
        const localType = modelExpression.localVariableName
          ? localTypes.get(modelExpression.localVariableName)
          : undefined;
        const typeName = localType && localType !== "var"
          ? localType
          : inferModelExpressionType(modelExpression.expression, resolvedHandler, classesByName);
        if (typeName) modelAttributes.set(attributeName, typeName);
      }
      return { ...resolvedHandler, modelAttributes };
    });
  }

  private findInheritedProperty(
    typeName: string,
    propertyName: string,
    cleanPropertyName: string,
    visited: Set<string>
  ): JavaProperty | undefined {
    const currentClass = this.findClass(typeName);
    if (!currentClass || visited.has(currentClass.qualifiedName)) return undefined;
    visited.add(currentClass.qualifiedName);

    const property = currentClass.properties.get(propertyName) ?? currentClass.properties.get(cleanPropertyName);
    if (property) {
      return {
        ...property,
        typeName: substituteTypeParameters(property.typeName, currentClass, typeName)
      };
    }
    for (const superType of superTypesForClass(currentClass)) {
      const resolvedSuperType = substituteTypeParameters(superType, currentClass, typeName);
      const inherited = this.findInheritedProperty(
        resolvedSuperType,
        propertyName,
        cleanPropertyName,
        visited
      );
      if (inherited) return inherited;
    }
    return undefined;
  }

  private findInheritedMethodReturnType(
    typeName: string,
    methodName: string,
    visited: Set<string>,
    parameterCount?: number
  ): string | undefined {
    const currentClass = this.findClass(typeName);
    if (!currentClass || visited.has(currentClass.qualifiedName)) return undefined;
    visited.add(currentClass.qualifiedName);

    const signatures = currentClass.methodSignatures?.get(methodName);
    const matchingSignatures = parameterCount === undefined
      ? signatures
      : signatures?.filter(({ parameterCount: count }) => count === parameterCount);
    const signatureReturnTypes = new Set(matchingSignatures?.map(({ typeName: result }) => result));
    const returnType = signatureReturnTypes.size === 1
      ? matchingSignatures?.[0]?.typeName
      : signatures === undefined
        ? currentClass.methodReturnTypes.get(methodName)
        : undefined;
    if (returnType) return substituteTypeParameters(returnType, currentClass, typeName);
    for (const superType of superTypesForClass(currentClass)) {
      const resolvedSuperType = substituteTypeParameters(superType, currentClass, typeName);
      const inherited = this.findInheritedMethodReturnType(
        resolvedSuperType,
        methodName,
        visited,
        parameterCount
      );
      if (inherited) return inherited;
    }
    return undefined;
  }

  private findInheritedMethodDefinition(
    typeName: string,
    methodName: string,
    visited: Set<string>
  ): JavaProperty | undefined {
    const currentClass = this.findClass(typeName);
    if (!currentClass || visited.has(currentClass.qualifiedName)) return undefined;
    visited.add(currentClass.qualifiedName);

    const method = currentClass.methodDefinitions.get(methodName);
    if (method) {
      return {
        ...method,
        typeName: substituteTypeParameters(method.typeName, currentClass, typeName)
      };
    }
    for (const superType of superTypesForClass(currentClass)) {
      const resolvedSuperType = substituteTypeParameters(superType, currentClass, typeName);
      const inherited = this.findInheritedMethodDefinition(resolvedSuperType, methodName, visited);
      if (inherited) return inherited;
    }
    return undefined;
  }

  private collectInheritedProperties(
    typeName: string,
    properties: Map<string, JavaProperty>,
    visited: Set<string>
  ): void {
    const currentClass = this.findClass(typeName);
    if (!currentClass || visited.has(currentClass.qualifiedName)) return;
    visited.add(currentClass.qualifiedName);
    for (const [name, property] of currentClass.properties) {
      if (!properties.has(name)) {
        properties.set(name, {
          ...property,
          typeName: substituteTypeParameters(property.typeName, currentClass, typeName)
        });
      }
    }
    for (const superType of superTypesForClass(currentClass)) {
      this.collectInheritedProperties(
        substituteTypeParameters(superType, currentClass, typeName),
        properties,
        visited
      );
    }
  }

  private collectInheritedMethods(
    typeName: string,
    properties: Map<string, JavaProperty>,
    visited: Set<string>
  ): void {
    const currentClass = this.findClass(typeName);
    if (!currentClass || visited.has(currentClass.qualifiedName)) return;
    visited.add(currentClass.qualifiedName);

    for (const method of currentClass.methodDefinitions.values()) {
      if (method.parameterCount !== 0) continue;
      const name = `${method.name}()`;
      if (!properties.has(name)) {
        properties.set(name, {
          ...method,
          name,
          typeName: substituteTypeParameters(method.typeName, currentClass, typeName)
        });
      }
    }
    for (const superType of superTypesForClass(currentClass)) {
      this.collectInheritedMethods(
        substituteTypeParameters(superType, currentClass, typeName),
        properties,
        visited
      );
    }
  }
}

export function normalizeTemplateName(name: string): string {
  const withoutFragment = name.split("::", 1)[0]?.trim() ?? "";
  return withoutFragment.replace(/\.html$/i, "").replaceAll("\\", "/").replace(/^\/+/, "");
}

export function sameFileUri(left: string, right: string): boolean {
  if (left === right) return true;
  const leftKey = fileUriKey(left);
  const rightKey = fileUriKey(right);
  return leftKey !== undefined && leftKey === rightKey;
}

export function normalizeRoute(route: string): string {
  const pathWithoutQuery = route.split(/[?(]/, 1)[0] ?? "";
  return `/${pathWithoutQuery.replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "/");
}

async function findFiles(root: string, extension: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }

  function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
    return typeof error.code === "string" ? error.code : undefined;
  }

  const files: string[] = [];
  const subDirPromises: Promise<string[]>[] = [];

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name)) {
        subDirPromises.push(findFiles(entryPath, extension));
      }
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension)) {
      files.push(entryPath);
    }
  }

  if (subDirPromises.length > 0) {
    const subLists = await Promise.all(subDirPromises);
    for (const subList of subLists) {
      files.push(...subList);
    }
  }

  return files;
}

async function readFileWithMtime(
  filePath: string,
  normalizedOpenDocuments: ReadonlyMap<string, string>,
  existingCache?: { readonly content: string; readonly mtimeMs?: number }
): Promise<{ readonly content: string; readonly mtimeMs?: number; readonly changed: boolean }> {
  const uriKey = fileUriKey(pathToFileURL(filePath).toString());
  const openContent = uriKey ? normalizedOpenDocuments.get(uriKey) : undefined;
  if (openContent !== undefined) {
    const changed = !existingCache || existingCache.content !== openContent;
    return { content: openContent, mtimeMs: undefined, changed };
  }

  let mtimeMs: number | undefined;
  try {
    const fileStat = await stat(filePath);
    mtimeMs = fileStat.mtimeMs;
    if (existingCache && existingCache.mtimeMs !== undefined && existingCache.mtimeMs === mtimeMs) {
      return { content: existingCache.content, mtimeMs, changed: false };
    }
  } catch {
    // ignore stat error, fallback to readFile
  }

  const content = await readFile(filePath, "utf8");
  const changed = !existingCache || existingCache.content !== content;
  return { content, mtimeMs, changed };
}

function fileUriKey(uri: string): string | undefined {
  try {
    const filePath = path.normalize(path.resolve(fileURLToPath(uri)));
    return process.platform === "win32" ? filePath.toLowerCase() : filePath;
  } catch {
    return undefined;
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function routeMatches(pattern: string, value: string): boolean {
  const normalizedPattern = normalizeRoute(pattern);
  const normalizedValue = normalizeRoute(value);
  if (normalizedPattern === normalizedValue) return true;
  const patternSegments = normalizedPattern.split("/").map((segment) => {
    if (segment === "**") return ".*";
    if (segment === "*") return "[^/]+";
    if (/^\{[^}]+\}$/.test(segment)) return "[^/]+";
    return escapeRegExp(segment);
  });
  return new RegExp(`^${patternSegments.join("/")}$`).test(normalizedValue);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function variableReferenceKey(reference: JavaVariableReference): string {
  const { uri, position, name } = reference;
  return `${uri}:${position.line}:${position.character}:${name}`;
}

function getterPropertyName(methodName: string, returnType: string): string | undefined {
  const suffix = methodName.startsWith("get")
    ? methodName.slice(3)
    : methodName.startsWith("is") && (returnType === "boolean" || returnType === "Boolean")
      ? methodName.slice(2)
      : "";
  return suffix ? suffix[0].toLowerCase() + suffix.slice(1) : undefined;
}

function superTypesForClass(javaClass: JavaClass): readonly string[] {
  if (javaClass.superTypeNames && javaClass.superTypeNames.length > 0) {
    return javaClass.superTypeNames;
  }
  return javaClass.superClassName ? [javaClass.superClassName] : [];
}

function findFragments(content: string): IndexedFragment[] {
  const fragments: IndexedFragment[] = [];
  for (const attribute of findThymeleafAttributes(content)) {
    if (attribute.name !== "th:fragment" && attribute.name !== "layout:fragment") continue;
    const rawName = attribute.value.trim();
    const parenIdx = rawName.indexOf("(");
    const name = (parenIdx >= 0 ? rawName.slice(0, parenIdx) : rawName).trim();
    if (!name) continue;
    let parameters: string[] | undefined;
    let requiredParameterCount: number | undefined;
    if (parenIdx >= 0) {
      const closeIdx = rawName.lastIndexOf(")");
      const paramsRaw = closeIdx > parenIdx ? rawName.slice(parenIdx + 1, closeIdx) : rawName.slice(parenIdx + 1);
      const parsed = paramsRaw
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      parameters = parsed.map((p) => p.split("=", 1)[0].trim()).filter((p) => p.length > 0);
      requiredParameterCount = parsed.filter((p) => !p.includes("=")).length;
    }
    const before = content.slice(0, attribute.nameStart);
    const lines = before.split("\n");
    fragments.push({
      name,
      position: { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 },
      ...(parameters !== undefined && { parameters, requiredParameterCount })
    });
  }
  return fragments;
}

function resolveSpringThymeleafPrefix(rawPrefix: string): string | undefined {
  let cleaned = rawPrefix.trim().replaceAll("\\", "/");
  if (!cleaned) return undefined;
  if (cleaned.startsWith("classpath:/")) {
    cleaned = `src/main/resources/${cleaned.slice("classpath:/".length)}`;
  } else if (cleaned.startsWith("classpath:")) {
    cleaned = `src/main/resources/${cleaned.slice("classpath:".length)}`;
  }
  cleaned = cleaned.replace(/^\/+|\/+$/g, "");
  return cleaned || undefined;
}

export function findThymesVars(content: string): IndexedThymesVar[] {
  const vars: IndexedThymesVar[] = [];
  const thymesVarPattern = /@thymesVar\s+(?:id=(["'])(.*?)\1\s+type=(["'])(.*?)\3|type=(["'])(.*?)\5\s+id=(["'])(.*?)\7)/g;
  for (const match of content.matchAll(thymesVarPattern)) {
    if (match.index === undefined) continue;
    const id = match[2] ?? match[8];
    const rawType = match[4] ?? match[6];
    if (!id || !rawType) continue;
    const idQuote = match[1] ?? match[7];
    const typeQuote = match[3] ?? match[5];
    if (!idQuote || !typeQuote) continue;
    const idAttributeStart = match[0].indexOf(`id=${idQuote}${id}${idQuote}`);
    const typeAttributeStart = match[0].indexOf(`type=${typeQuote}${rawType}${typeQuote}`);
    if (idAttributeStart < 0 || typeAttributeStart < 0) continue;
    const idOffset = match.index + idAttributeStart + `id=${idQuote}`.length;
    const typeOffset = match.index + typeAttributeStart + `type=${typeQuote}`.length;
    const typeName = rawType
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .trim();
    const idBefore = content.slice(0, idOffset);
    const idLines = idBefore.split("\n");
    const typeBefore = content.slice(0, typeOffset);
    const typeLines = typeBefore.split("\n");
    vars.push({
      id,
      typeName,
      rawTypeName: rawType,
      position: { line: idLines.length - 1, character: idLines.at(-1)?.length ?? 0 },
      typePosition: { line: typeLines.length - 1, character: typeLines.at(-1)?.length ?? 0 }
    });
  }
  return vars;
}

export function parsePropertiesFile(content: string, uri: string): IndexedMessageProperty[] {
  const result: IndexedMessageProperty[] = [];
  const lines = content.split(/\r\n|\n|\r/);
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const logicalStartLine = lineIndex;
    let logicalLine = lines[lineIndex] ?? "";
    while (hasUnescapedTrailingBackslash(logicalLine) && lineIndex + 1 < lines.length) {
      logicalLine = logicalLine.slice(0, -1) + (lines[lineIndex + 1] ?? "").trimStart();
      lineIndex += 1;
    }
    lineIndex += 1;

    const leadingWhitespace = /^\s*/.exec(logicalLine)?.[0].length ?? 0;
    const rawLine = logicalLine.slice(leadingWhitespace);
    if (!rawLine || rawLine.startsWith("#") || rawLine.startsWith("!")) continue;

    let separatorIndex = -1;
    let escaped = false;
    for (let index = 0; index < rawLine.length; index += 1) {
      const character = rawLine[index];
      if (!escaped && (character === "=" || character === ":" || /\s/.test(character))) {
        separatorIndex = index;
        break;
      }
      if (character === "\\" && !escaped) escaped = true;
      else escaped = false;
    }

    const keyEnd = separatorIndex < 0 ? rawLine.length : separatorIndex;
    const rawKey = rawLine.slice(0, keyEnd);
    if (!rawKey) continue;

    let valueStart = keyEnd;
    while (valueStart < rawLine.length && /\s/.test(rawLine[valueStart])) valueStart += 1;
    if (rawLine[valueStart] === "=" || rawLine[valueStart] === ":") valueStart += 1;
    while (valueStart < rawLine.length && /\s/.test(rawLine[valueStart])) valueStart += 1;

    const key = decodePropertiesEscapes(rawKey);
    const value = decodePropertiesEscapes(rawLine.slice(valueStart));
    const property: IndexedMessageProperty = {
      key,
      value,
      uri,
      position: { line: logicalStartLine, character: leadingWhitespace }
    };
    const existingIndex = result.findIndex((item) => item.key === key);
    if (existingIndex >= 0) result[existingIndex] = property;
    else result.push(property);
  }
  return result;
}

function hasUnescapedTrailingBackslash(value: string): boolean {
  let count = 0;
  for (let index = value.length - 1; index >= 0 && value[index] === "\\"; index -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function decodePropertiesEscapes(value: string): string {
  return value.replace(/\\u([0-9a-fA-F]{4})|\\(.)/gs, (_match, unicode: string | undefined, escaped: string | undefined) => {
    if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16));
    switch (escaped) {
      case "t": return "\t";
      case "n": return "\n";
      case "r": return "\r";
      case "f": return "\f";
      default: return escaped ?? "";
    }
  });
}

function createBuiltinProperty(name: string, typeName: string): JavaProperty {
  return {
    name,
    typeName,
    uri: "",
    position: { line: 0, character: 0 }
  };
}

const BUILTIN_TYPE_PROPERTIES = new Map<string, JavaProperty[]>([
  ["String", [
    createBuiltinProperty("length()", "int"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("isBlank()", "boolean"),
    createBuiltinProperty("toUpperCase()", "String"),
    createBuiltinProperty("toLowerCase()", "String"),
    createBuiltinProperty("trim()", "String"),
    createBuiltinProperty("strip()", "String"),
    createBuiltinProperty("substring(int)", "String"),
    createBuiltinProperty("contains(CharSequence)", "boolean"),
    createBuiltinProperty("startsWith(String)", "boolean"),
    createBuiltinProperty("endsWith(String)", "boolean")
  ]],
  ["Page", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("getSize", "int"),
    createBuiltinProperty("number", "int"),
    createBuiltinProperty("getNumber", "int"),
    createBuiltinProperty("numberOfElements", "int"),
    createBuiltinProperty("getNumberOfElements", "int"),
    createBuiltinProperty("totalPages", "int"),
    createBuiltinProperty("getTotalPages", "int"),
    createBuiltinProperty("totalElements", "long"),
    createBuiltinProperty("getTotalElements", "long"),
    createBuiltinProperty("first", "boolean"),
    createBuiltinProperty("isFirst()", "boolean"),
    createBuiltinProperty("last", "boolean"),
    createBuiltinProperty("isLast()", "boolean"),
    createBuiltinProperty("hasNext()", "boolean"),
    createBuiltinProperty("hasPrevious()", "boolean"),
    createBuiltinProperty("hasContent()", "boolean"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("content", "java.util.List"),
    createBuiltinProperty("getContent", "java.util.List"),
    createBuiltinProperty("sort", "org.springframework.data.domain.Sort"),
    createBuiltinProperty("pageable", "org.springframework.data.domain.Pageable")
  ]],
  ["Slice", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("getSize", "int"),
    createBuiltinProperty("number", "int"),
    createBuiltinProperty("getNumber", "int"),
    createBuiltinProperty("numberOfElements", "int"),
    createBuiltinProperty("getNumberOfElements", "int"),
    createBuiltinProperty("first", "boolean"),
    createBuiltinProperty("isFirst()", "boolean"),
    createBuiltinProperty("last", "boolean"),
    createBuiltinProperty("isLast()", "boolean"),
    createBuiltinProperty("hasNext()", "boolean"),
    createBuiltinProperty("hasPrevious()", "boolean"),
    createBuiltinProperty("hasContent()", "boolean"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("content", "java.util.List"),
    createBuiltinProperty("getContent", "java.util.List")
  ]],
  ["List", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean")
  ]],
  ["Collection", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean")
  ]],
  ["Set", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean")
  ]],
  ["Map", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("containsKey(Object)", "boolean"),
    createBuiltinProperty("containsValue(Object)", "boolean"),
    createBuiltinProperty("keySet()", "java.util.Set"),
    createBuiltinProperty("values()", "java.util.Collection"),
    createBuiltinProperty("entrySet()", "java.util.Set")
  ]],
  ["HashMap", [
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("containsKey(Object)", "boolean"),
    createBuiltinProperty("containsValue(Object)", "boolean"),
    createBuiltinProperty("keySet()", "java.util.Set"),
    createBuiltinProperty("values()", "java.util.Collection"),
    createBuiltinProperty("entrySet()", "java.util.Set")
  ]],
  ["Optional", [
    createBuiltinProperty("present", "boolean"),
    createBuiltinProperty("isPresent()", "boolean"),
    createBuiltinProperty("empty", "boolean"),
    createBuiltinProperty("isEmpty()", "boolean"),
    createBuiltinProperty("get()", "java.lang.Object")
  ]],
  ["IterStatus", [
    createBuiltinProperty("index", "int"),
    createBuiltinProperty("getIndex()", "int"),
    createBuiltinProperty("count", "int"),
    createBuiltinProperty("getCount()", "int"),
    createBuiltinProperty("size", "int"),
    createBuiltinProperty("getSize()", "int"),
    createBuiltinProperty("current", "java.lang.Object"),
    createBuiltinProperty("getCurrent()", "java.lang.Object"),
    createBuiltinProperty("even", "boolean"),
    createBuiltinProperty("isEven()", "boolean"),
    createBuiltinProperty("odd", "boolean"),
    createBuiltinProperty("isOdd()", "boolean"),
    createBuiltinProperty("first", "boolean"),
    createBuiltinProperty("isFirst()", "boolean"),
    createBuiltinProperty("last", "boolean"),
    createBuiltinProperty("isLast()", "boolean")
  ]]
]);

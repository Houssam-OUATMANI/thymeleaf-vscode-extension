import { pathToFileURL } from "node:url";

export interface SourcePosition {
  readonly line: number;
  readonly character: number;
}

export interface JavaProperty {
  readonly name: string;
  readonly typeName: string;
  readonly uri: string;
  readonly position: SourcePosition;
  readonly renameable?: boolean;
  readonly parameterCount?: number;
  readonly javadoc?: string;
}

export interface JavaMethodSignature {
  readonly typeName: string;
  readonly parameterCount?: number;
  readonly javadoc?: string;
}

export interface JavaClass {
  readonly name: string;
  readonly qualifiedName: string;
  readonly uri: string;
  readonly position: SourcePosition;
  readonly properties: ReadonlyMap<string, JavaProperty>;
  readonly methodReturnTypes: ReadonlyMap<string, string>;
  readonly methodDefinitions: ReadonlyMap<string, JavaProperty>;
  readonly methodSignatures?: ReadonlyMap<string, readonly JavaMethodSignature[]>;
  readonly typeParameters?: readonly string[];
  readonly superClassName?: string;
  readonly superTypeNames?: readonly string[];
  readonly javadoc?: string;
}

export interface JavaTypeReference {
  readonly uri: string;
  readonly position: SourcePosition;
  readonly typeName: string;
}

export interface JavaVariableReference {
  readonly uri: string;
  readonly position: SourcePosition;
  readonly name: string;
}

export interface JavaInferredVariableType extends JavaVariableReference {
  readonly typeName: string;
}

export interface SpringBeanInfo {
  readonly name: string;
  readonly typeName: string;
  readonly uri: string;
  readonly position: SourcePosition;
}

export interface ControllerHandler {
  readonly uri: string;
  readonly name: string;
  readonly routePaths: readonly string[];
  readonly viewName: string | undefined;
  readonly viewNames?: readonly string[];
  readonly viewNameRange?: { readonly start: SourcePosition; readonly end: SourcePosition };
  readonly viewTargets?: readonly { readonly name: string; readonly range: { readonly start: SourcePosition; readonly end: SourcePosition } }[];
  readonly position: SourcePosition;
  readonly modelAttributes: ReadonlyMap<string, string>;
  readonly modelAttributePositions: ReadonlyMap<string, SourcePosition>;
  readonly modelAttributeExpressions: ReadonlyMap<string, {
    readonly expression: string;
    readonly position: SourcePosition;
    readonly localVariableName?: string;
  }>;
  readonly localTypes?: ReadonlyMap<string, string>;
  readonly localVariablePositions?: ReadonlyMap<string, SourcePosition>;
  readonly ownerType: string;
}

export interface JavaSourceIndex {
  readonly classes: readonly JavaClass[];
  readonly handlers: readonly ControllerHandler[];
  readonly securityRoutes: readonly string[];
  readonly typeReferences: readonly JavaTypeReference[];
  readonly globalModelAttributes: ReadonlyMap<string, string>;
  readonly globalModelAttributePositions: ReadonlyMap<string, { readonly uri: string; readonly position: SourcePosition }>;
  readonly springBeans: readonly SpringBeanInfo[];
}

interface Token {
  readonly text: string;
  readonly kind: "identifier" | "string" | "symbol";
  readonly start: number;
  readonly end: number;
  readonly leadingJavadoc?: string;
}

interface Annotation {
  readonly name: string;
  readonly stringArguments: readonly string[];
  readonly stringArgumentOffsets: readonly number[];
  readonly tokenIndex: number;
}

interface ParsedParameter {
  readonly name: string;
  readonly typeName: string;
  readonly modelAttributeName: string | undefined;
  readonly modelAttributeOffset: number | undefined;
  readonly nameTokenIndex: number;
  readonly typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
  readonly javadoc?: string;
}

const CONTROLLER_ANNOTATIONS = new Set(["Controller", "RestController"]);
const ADVICE_ANNOTATIONS = new Set(["ControllerAdvice", "RestControllerAdvice"]);
const SPRING_BEAN_ANNOTATIONS = new Set([
  "Component", "Service", "Repository", "Controller", "RestController", "Configuration"
]);
const REQUEST_MAPPINGS = new Set([
  "RequestMapping",
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "PatchMapping",
  "DeleteMapping"
]);
const SECURITY_ROUTE_METHODS = new Set([
  "loginPage",
  "loginProcessingUrl",
  "defaultSuccessUrl",
  "successForwardUrl",
  "failureUrl",
  "failureForwardUrl",
  "logoutUrl",
  "logoutSuccessUrl",
  "accessDeniedPage",
  "invalidSessionUrl",
  "expiredUrl"
]);

export interface ParsedJavaSource {
  readonly classes: readonly JavaClass[];
  readonly handlers: readonly ControllerHandler[];
  readonly securityRoutes: readonly string[];
  readonly typeReferences: readonly JavaTypeReference[];
  readonly globalModelAttributes: ReadonlyMap<string, string>;
  readonly globalModelAttributePositions: ReadonlyMap<string, { readonly uri: string; readonly position: SourcePosition }>;
  readonly springBeans: readonly SpringBeanInfo[];
}

export function indexJavaSources(
  sources: ReadonlyMap<string, string>,
  cache?: Map<string, { readonly content: string; readonly mtimeMs?: number; readonly parsed: ParsedJavaSource }>
): JavaSourceIndex {
  const classes: JavaClass[] = [];
  const handlers: ControllerHandler[] = [];
  const securityRoutes: string[] = [];
  const typeReferences: JavaTypeReference[] = [];
  const globalModelAttributes = new Map<string, string>();
  const globalModelAttributePositions = new Map<string, { uri: string; position: SourcePosition }>();
  const springBeans: SpringBeanInfo[] = [];

  for (const [filePath, source] of sources) {
    let cached = cache?.get(filePath);
    if (!cached || cached.content !== source) {
      const newlyParsed = parseJavaSource(filePath, source);
      cached = { content: source, mtimeMs: cached?.mtimeMs, parsed: newlyParsed };
      cache?.set(filePath, cached);
    }
    const parsed = cached.parsed;
    classes.push(...parsed.classes);
    handlers.push(...parsed.handlers);
    securityRoutes.push(...parsed.securityRoutes);
    typeReferences.push(...parsed.typeReferences);
    for (const [name, type] of parsed.globalModelAttributes) globalModelAttributes.set(name, type);
    for (const [name, pos] of parsed.globalModelAttributePositions) globalModelAttributePositions.set(name, pos);
    springBeans.push(...parsed.springBeans);
  }

  if (cache) {
    for (const key of cache.keys()) {
      if (!sources.has(key)) cache.delete(key);
    }
  }

  const classesByName = new Map<string, JavaClass>();
  for (const javaClass of classes) {
    classesByName.set(javaClass.name, javaClass);
    classesByName.set(javaClass.qualifiedName, javaClass);
  }

  const resolvedHandlers = handlers.map((handler) => {
    const modelAttributes = new Map(handler.modelAttributes);
    for (const [attributeName, modelExpression] of handler.modelAttributeExpressions) {
    const localType = modelExpression.localVariableName
      ? handler.localTypes?.get(modelExpression.localVariableName)
      : undefined;
    const typeName = localType && localType !== "var"
      ? localType
      : inferModelExpressionType(modelExpression.expression, handler, classesByName);
    if (typeName) modelAttributes.set(attributeName, typeName);
    }
    const modelAttributePositions = new Map(handler.modelAttributePositions);
    for (const [attributeName, modelExpression] of handler.modelAttributeExpressions) {
      modelAttributePositions.set(attributeName, modelExpression.position);
    }
    return { ...handler, modelAttributes, modelAttributePositions };
  });

  return {
    classes,
    handlers: resolvedHandlers,
    securityRoutes,
    typeReferences,
    globalModelAttributes,
    globalModelAttributePositions,
    springBeans
  };
}

function parseJavaSource(
  filePath: string,
  source: string
): {
  classes: JavaClass[];
  handlers: ControllerHandler[];
  securityRoutes: string[];
  typeReferences: JavaTypeReference[];
  globalModelAttributes: Map<string, string>;
  globalModelAttributePositions: Map<string, { uri: string; position: SourcePosition }>;
  springBeans: SpringBeanInfo[];
} {
  const tokens = tokenizeJava(source);
  const packageName = readPackageName(tokens);
  const uri = pathToFileURL(filePath).toString();
  const classes: JavaClass[] = [];
  const handlers: ControllerHandler[] = [];
  const securityRoutes: string[] = [];
  const typeReferences: JavaTypeReference[] = [];
  const globalModelAttributes = new Map<string, string>();
  const globalModelAttributePositions = new Map<string, { uri: string; position: SourcePosition }>();
  const springBeans: SpringBeanInfo[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    if (!["class", "record", "enum", "interface"].includes(tokens[index].text)) {
      continue;
    }

    const nameToken = tokens[index + 1];
    if (!nameToken || nameToken.kind !== "identifier") {
      continue;
    }
    const bodyStart = findNextToken(tokens, index + 2, "{");
    const bodyEnd = bodyStart < 0 ? -1 : findMatching(tokens, bodyStart, "{", "}");
    if (bodyEnd < 0) {
      continue;
    }

    const declarationKeyword = tokens[index].text;
    const typeParameters = parseTypeParameters(tokens, index + 2, bodyStart);
    const headerTypeReferences = getTypeReferencesInRange(tokens, index + 2, bodyStart)
      .filter(({ typeName }) =>
        !typeParameters.includes(typeName) &&
        !["extends", "implements", "permits", "super"].includes(typeName)
      );
    typeReferences.push(...toJavaTypeReferences(headerTypeReferences, uri, source, tokens));
    const className = nameToken.text;
    const enclosingTypes = findEnclosingTypeNames(tokens, index);
    const qualifiedClassName = [...enclosingTypes, className].join(".");
    const qualifiedName = packageName ? `${packageName}.${qualifiedClassName}` : qualifiedClassName;
    const classAnnotations = readAnnotations(tokens, declarationStart(tokens, index), index);

    let superClassName: string | undefined;
    let genericDepth = 0;
    for (let i = index + 2; i < bodyStart; i += 1) {
      if (tokens[i].text === "<") genericDepth += 1;
      else if (tokens[i].text === ">") genericDepth -= 1;
      if (
        genericDepth === 0 &&
        tokens[i].text === "extends" &&
        tokens[i + 1]?.kind === "identifier"
      ) {
        superClassName = tokens[i + 1].text;
        break;
      }
    }
    const superTypeNames = readSuperTypeNames(tokens, index + 2, bodyStart);

    let membersBodyStart = bodyStart;
    if (declarationKeyword === "enum") {
      let enumBraceDepth = 1;
      let enumParenDepth = 0;
      for (let i = bodyStart + 1; i < bodyEnd; i++) {
        const t = tokens[i].text;
        if (t === "{") enumBraceDepth++;
        else if (t === "}") enumBraceDepth--;
        else if (t === "(") enumParenDepth++;
        else if (t === ")") enumParenDepth--;
        else if (t === ";" && enumBraceDepth === 1 && enumParenDepth === 0) {
          membersBodyStart = i;
          break;
        }
      }
    }

    const classMembers = declarationKeyword === "enum" && membersBodyStart === bodyStart
      ? []
      : readClassMembers(tokens, membersBodyStart, bodyEnd);
    if (
      classAnnotations.some(({ name }) => name === "Configuration" || name === "EnableWebSecurity") ||
      classMembers.some((member) =>
        member.kind === "method" && member.returnType.split(".").at(-1) === "SecurityFilterChain"
      )
    ) {
      securityRoutes.push(...readSecurityRoutes(tokens, bodyStart, bodyEnd));
    }
    const properties = new Map<string, JavaProperty>();
    const methodReturnTypes = new Map<string, string>();
    const methodCandidates = new Map<string, JavaProperty[]>();

    if (declarationKeyword === "record") {
      const openParen = findNextToken(tokens, index + 2, "(");
      if (openParen >= 0 && openParen < bodyStart) {
        const closeParen = findMatching(tokens, openParen, "(", ")");
        if (closeParen > openParen && closeParen < bodyStart) {
          const recordParams = parseParameters(tokens, openParen + 1, closeParen);
          for (const param of recordParams) {
            typeReferences.push(...toJavaTypeReferences(param.typeReferences, uri, source, tokens));
            properties.set(param.name, {
              name: param.name,
              typeName: param.typeName,
              uri,
              position: positionAt(source, tokens[param.nameTokenIndex].start),
              renameable: true,
              ...(param.javadoc !== undefined && { javadoc: param.javadoc })
            });
            methodReturnTypes.set(param.name, param.typeName);
            const getter = `get${param.name[0].toUpperCase()}${param.name.slice(1)}`;
            methodReturnTypes.set(getter, param.typeName);
          }
        }
      }
    } else if (declarationKeyword === "enum") {
      const enumConstants = parseEnumConstants(tokens, bodyStart + 1, bodyEnd);
      for (const constant of enumConstants) {
        properties.set(constant.name, {
          name: constant.name,
          typeName: qualifiedName,
          uri,
          position: positionAt(source, tokens[constant.tokenIndex].start),
          renameable: true,
          ...(constant.javadoc !== undefined && { javadoc: constant.javadoc })
        });
        methodReturnTypes.set(constant.name, qualifiedName);
      }
      methodReturnTypes.set("name", "java.lang.String");
      methodReturnTypes.set("ordinal", "int");
      methodReturnTypes.set("values", `${qualifiedName}[]`);
    }

    for (const member of classMembers) {
      typeReferences.push(...toJavaTypeReferences(member.typeReferences, uri, source, tokens));
      if (member.kind === "field") {
        properties.set(member.name, {
          name: member.name,
          typeName: member.typeName,
          uri,
          position: positionAt(source, tokens[member.nameTokenIndex].start),
          renameable: true,
          ...(member.javadoc !== undefined && { javadoc: member.javadoc })
        });
      } else {
        const candidates = methodCandidates.get(member.name) ?? [];
        candidates.push({
          name: member.name,
          typeName: member.returnType,
          uri,
          position: positionAt(source, tokens[member.nameTokenIndex].start),
          renameable: true,
          parameterCount: member.parameters.length,
          ...(member.javadoc !== undefined && { javadoc: member.javadoc })
        });
        methodCandidates.set(member.name, candidates);
        const getterProperty = getterPropertyName(member.name);
        if (getterProperty && member.returnType !== "void") {
          const existing = properties.get(getterProperty);
          if (!existing) {
            properties.set(getterProperty, {
              name: getterProperty,
              typeName: member.returnType,
              uri,
              position: positionAt(source, tokens[member.nameTokenIndex].start),
              renameable: false,
              ...(member.javadoc !== undefined && { javadoc: member.javadoc })
            });
          } else if (member.javadoc && !existing.javadoc) {
            properties.set(getterProperty, {
              ...existing,
              javadoc: member.javadoc
            });
          }
        }
      }
    }

    for (const [name, candidates] of methodCandidates) {
      const returnTypes = new Set(candidates.map(({ typeName }) => typeName));
      if (returnTypes.size === 1 && candidates[0]) {
        methodReturnTypes.set(name, candidates[0].typeName);
      }
    }

    const methodDefinitions = new Map<string, JavaProperty>();
    for (const [name, candidates] of methodCandidates) {
      if (candidates.length === 1 && candidates[0]) {
        methodDefinitions.set(name, candidates[0]);
      }
    }

    const hasLombokGetter = classAnnotations.some(({ name }) =>
      name === "Data" || name === "Getter" || name === "Value" || name === "Builder"
    );
    if (hasLombokGetter) {
      for (const [propName, prop] of properties) {
        const getter = `get${propName[0].toUpperCase()}${propName.slice(1)}`;
        if (!methodReturnTypes.has(getter)) {
          methodReturnTypes.set(getter, prop.typeName);
        }
        const isGetter = `is${propName[0].toUpperCase()}${propName.slice(1)}`;
        if (!methodReturnTypes.has(isGetter) && (prop.typeName === "boolean" || prop.typeName === "Boolean")) {
          methodReturnTypes.set(isGetter, prop.typeName);
        }
      }
    }

    classes.push({
      name: className,
      qualifiedName,
      uri,
      position: positionAt(source, nameToken.start),
      properties,
      methodReturnTypes,
      methodDefinitions,
      methodSignatures: new Map(
        [...methodCandidates].map(([name, candidates]) => [
          name,
          candidates.map(({ typeName, parameterCount }) => ({
            typeName,
            ...(parameterCount !== undefined && { parameterCount })
          }))
        ])
      ),
      typeParameters,
      superClassName,
      superTypeNames
    });

    const beanAnnotation = classAnnotations.find(({ name }) => SPRING_BEAN_ANNOTATIONS.has(name));
    if (beanAnnotation) {
      const explicitName = beanAnnotation.stringArguments[0]?.trim();
      const beanName = explicitName || decapitalize(className);
      springBeans.push({
        name: beanName,
        typeName: qualifiedName,
        uri,
        position: positionAt(source, nameToken.start)
      });
    }

    if (classAnnotations.some(({ name }) => ADVICE_ANNOTATIONS.has(name))) {
      for (const member of classMembers) {
        if (member.kind === "method" && member.modelAttributeName) {
          globalModelAttributes.set(member.modelAttributeName, member.returnType);
          globalModelAttributePositions.set(
            member.modelAttributeName,
            { uri, position: positionAt(source, tokens[member.nameTokenIndex].start) }
          );
        }
      }
    }

    if (!classAnnotations.some(({ name }) => CONTROLLER_ANNOTATIONS.has(name))) {
      continue;
    }

    const classPaths = annotationPaths(classAnnotations, "RequestMapping");
    const classModelAttributes = new Map<string, string>();
    const classModelAttributePositions = new Map<string, SourcePosition>();
    for (const member of classMembers) {
      if (member.kind === "method" && member.modelAttributeName) {
        classModelAttributes.set(member.modelAttributeName, member.returnType);
        classModelAttributePositions.set(
          member.modelAttributeName,
          positionAt(source, tokens[member.nameTokenIndex].start)
        );
      }
    }

    for (const member of classMembers) {
      if (member.kind !== "method") {
        continue;
      }

      const methodAnnotations = member.annotations;
      const methodMappings = methodAnnotations.filter(({ name }) => REQUEST_MAPPINGS.has(name));
      const routePaths = methodMappings.flatMap((annotation) => annotationPaths([annotation], annotation.name));
      const effectiveRoutePaths = methodMappings.length > 0
        ? combinePaths(classPaths, routePaths)
        : [];
      const modelAttributes = new Map(classModelAttributes);
      const modelAttributePositions = new Map(classModelAttributePositions);
      const modelAttributeExpressions = new Map<
        string,
        { expression: string; position: SourcePosition; localVariableName?: string }
      >();

      for (const parameter of member.parameters) {
        if (parameter.modelAttributeName) {
          modelAttributes.set(parameter.modelAttributeName, parameter.typeName);
          if (parameter.modelAttributeOffset !== undefined) {
            modelAttributePositions.set(
              parameter.modelAttributeName,
              positionAt(source, parameter.modelAttributeOffset)
            );
          }
        } else if (
          !isSimpleJavaType(parameter.typeName) &&
          !isSpringInfrastructureType(parameter.typeName)
        ) {
          modelAttributes.set(parameter.name, parameter.typeName);
        }
      }
      if (member.modelAttributeName) {
        modelAttributes.set(member.modelAttributeName, member.returnType);
        modelAttributePositions.set(
          member.modelAttributeName,
          positionAt(source, tokens[member.nameTokenIndex].start)
        );
      }

      for (const [key, variableName, attributeNameTokenIndex] of member.addedModelVariables) {
        const parameter = member.parameters.find(({ name }) => name === variableName);
        if (parameter) {
          modelAttributes.set(key, parameter.typeName);
        }
        const local = member.localVariables.get(variableName);
        if (local && local.typeName !== "var") {
          modelAttributes.set(key, local.typeName);
        }
        modelAttributeExpressions.set(key, {
          expression: local?.expression ?? variableName,
          position: positionAt(source, tokens[attributeNameTokenIndex].start + 1),
          ...(local && { localVariableName: variableName })
        });
      }

      let effectiveViewName = member.viewName;
      let effectiveViewNames = member.viewNames ?? (member.viewName ? [member.viewName] : []);
      if (
        !effectiveViewName &&
        effectiveRoutePaths.length > 0 &&
        (member.returnType === "void" || member.returnType === "Model" || member.returnType === "ModelMap")
      ) {
        const conventionPath = effectiveRoutePaths[0].replace(/^\/+/, "").replace(/\.html$/i, "");
        if (conventionPath && !conventionPath.includes("{")) {
          effectiveViewName = conventionPath;
          effectiveViewNames = [conventionPath];
        }
      }

      handlers.push({
        uri,
        name: member.name,
        routePaths: effectiveRoutePaths,
        viewName: effectiveViewName,
        viewNames: effectiveViewNames,
        viewNameRange: member.viewNameOffsets
          ? {
              start: positionAt(source, member.viewNameOffsets.start),
              end: positionAt(source, member.viewNameOffsets.end)
            }
          : undefined,
        viewTargets: member.viewTargets?.map((target) => ({
          name: target.name,
          range: {
            start: positionAt(source, target.start),
            end: positionAt(source, target.end)
          }
        })),
        position: positionAt(source, tokens[member.nameTokenIndex].start),
        modelAttributes,
        modelAttributePositions,
        modelAttributeExpressions,
        localTypes: new Map([
          ...member.parameters.map((p) => [p.name, p.typeName] as [string, string]),
          ...Array.from(member.localVariables.entries()).map(([k, v]) => [k, v.typeName] as [string, string])
        ]),
        localVariablePositions: new Map(
          [...member.localVariablePositions].map(([name, tokenIndex]) => [
            name,
            positionAt(source, tokens[tokenIndex].start)
          ])
        ),
        ownerType: qualifiedName
      });
    }

  }

  return {
    classes,
    handlers,
    securityRoutes,
    typeReferences,
    globalModelAttributes,
    globalModelAttributePositions,
    springBeans
  };
}

function readSecurityRoutes(tokens: readonly Token[], start: number, end: number): string[] {
  const routes: string[] = [];
  for (let index = start + 1; index < end; index += 1) {
    const methodName = tokens[index];
    if (
      methodName.kind !== "identifier" ||
      (!SECURITY_ROUTE_METHODS.has(methodName.text) && !/(?:Url|Page|Uri|Path)$/.test(methodName.text)) ||
      tokens[index + 1]?.text !== "("
    ) {
      continue;
    }

    const openParen = index + 1;
    const closeParen = findMatching(tokens, openParen, "(", ")");
    const argument = tokens[openParen + 1];
    if (closeParen > openParen && argument?.kind === "string" && argument.text.startsWith("/")) {
      routes.push(argument.text.trim());
    }
  }
  return routes;
}

type ClassMember =
  | {
      readonly kind: "field";
      readonly name: string;
      readonly typeName: string;
      readonly nameTokenIndex: number;
      readonly typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
      readonly javadoc?: string;
    }
  | {
      readonly kind: "method";
      readonly name: string;
      readonly returnType: string;
      readonly nameTokenIndex: number;
      readonly annotations: readonly Annotation[];
      readonly parameters: readonly ParsedParameter[];
      readonly localVariables: ReadonlyMap<string, {
        readonly typeName: string;
        readonly expression?: string;
        readonly tokenIndex: number;
        readonly typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
      }>;
      readonly localVariablePositions: ReadonlyMap<string, number>;
      readonly modelAttributeName: string | undefined;
      readonly addedModelVariables: readonly [string, string, number][];
      readonly viewName: string | undefined;
      readonly viewNames?: readonly string[];
      readonly viewNameOffsets?: { readonly start: number; readonly end: number };
      readonly viewTargets?: readonly { readonly name: string; readonly start: number; readonly end: number }[];
      readonly typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
      readonly javadoc?: string;
    };

function readClassMembers(tokens: readonly Token[], bodyStart: number, bodyEnd: number): ClassMember[] {
  const members: ClassMember[] = [];
  let memberStart = bodyStart + 1;
  let braceDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let index = bodyStart + 1; index < bodyEnd; index += 1) {
    const token = tokens[index];
    if (token.text === "(") parenDepth += 1;
    if (token.text === ")") parenDepth -= 1;
    if (token.text === "[") bracketDepth += 1;
    if (token.text === "]") bracketDepth -= 1;

    if (token.text === "{" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 1) {
      const close = findMatching(tokens, index, "{", "}");
      if (close < 0) break;
      const isNestedType = tokens
        .slice(memberStart, index)
        .some(({ text }) => ["class", "record", "enum", "interface"].includes(text));
      if (!isNestedType) {
        const method = parseMethod(tokens, memberStart, index, close);
        if (method) members.push(method);
      }
      index = close;
      memberStart = close + 1;
      continue;
    }

    if (token.text === "}" && parenDepth === 0 && bracketDepth === 0) {
      braceDepth -= 1;
      continue;
    }

    if (token.text === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 1) {
      let hasRootEquals = false;
      let pD = 0;
      let bD = 0;
      for (let i = memberStart; i < index; i++) {
        if (tokens[i].text === "(") pD++;
        else if (tokens[i].text === ")") pD--;
        else if (tokens[i].text === "[") bD++;
        else if (tokens[i].text === "]") bD--;
        else if (tokens[i].text === "=" && pD === 0 && bD === 0) {
          hasRootEquals = true;
          break;
        }
      }

      if (hasRootEquals) {
        const field = parseField(tokens, memberStart, index);
        if (field) members.push(field);
      } else {
        const method = parseMethod(tokens, memberStart, index, index);
        if (method) {
          members.push(method);
        } else {
          const field = parseField(tokens, memberStart, index);
          if (field) members.push(field);
        }
      }
      memberStart = index + 1;
    }
  }

  return members;
}

function parseTypeParameters(tokens: readonly Token[], start: number, end: number): string[] {
  if (tokens[start]?.text !== "<") return [];
  const parameters: string[] = [];
  let depth = 0;
  let segmentStart = start + 1;
  for (let index = start + 1; index < end; index += 1) {
    if (tokens[index].text === "<") depth += 1;
    else if (tokens[index].text === ">") {
      if (depth === 0) {
        const firstIdentifier = tokens.slice(segmentStart, index).find(({ kind }) => kind === "identifier");
        if (firstIdentifier) parameters.push(firstIdentifier.text);
        break;
      }
      depth -= 1;
    } else if (tokens[index].text === "," && depth === 0) {
      const firstIdentifier = tokens.slice(segmentStart, index).find(({ kind }) => kind === "identifier");
      if (firstIdentifier) parameters.push(firstIdentifier.text);
      segmentStart = index + 1;
    }
  }
  return parameters;
}

function parseMethod(
  tokens: readonly Token[],
  memberStart: number,
  headerEnd: number,
  bodyEnd: number
): Extract<ClassMember, { kind: "method" }> | undefined {
  let openParen = -1;
  for (let index = memberStart; index < headerEnd; index += 1) {
    if (
      tokens[index].text === "(" &&
      isIdentifier(tokens[index - 1]) &&
      tokens[index - 2]?.text !== "@" &&
      findDeclaredType(tokens, memberStart, index - 1)
    ) {
      let hasRootEquals = false;
      let pD = 0;
      let bD = 0;
      for (let i = memberStart; i < index; i++) {
        if (tokens[i].text === "(") pD++;
        else if (tokens[i].text === ")") pD--;
        else if (tokens[i].text === "[") bD++;
        else if (tokens[i].text === "]") bD--;
        else if (tokens[i].text === "=" && pD === 0 && bD === 0) {
          hasRootEquals = true;
          break;
        }
      }
      if (!hasRootEquals) {
        openParen = index;
      }
    }
  }
  if (openParen < 1 || tokens[openParen - 1].kind !== "identifier") return undefined;
  const nameTokenIndex = openParen - 1;
  const name = tokens[nameTokenIndex].text;
  if (["if", "for", "while", "switch", "catch", "synchronized"].includes(name)) return undefined;

  const closeParen = findMatching(tokens, openParen, "(", ")");
  if (closeParen < 0 || closeParen > headerEnd) return undefined;
  const returnTypeInfo = findDeclaredTypeInfo(tokens, memberStart, nameTokenIndex);
  if (!returnTypeInfo) return undefined;

  const annotations = readAnnotations(tokens, memberStart, nameTokenIndex);
  const parameters = parseParameters(tokens, openParen + 1, closeParen);
  const methodBodyStart = tokens[headerEnd]?.text === "{" ? headerEnd : -1;
  const methodBody = methodBodyStart >= 0
    ? tokens.slice(methodBodyStart + 1, bodyEnd)
    : [];
  const localVariables = findLocalVariables(methodBody);
  const localVariablePositions = new Map(
    [...localVariables].map(([name, variable]) => [
      name,
      methodBodyStart + 1 + variable.tokenIndex
    ])
  );
  const typeReferences = [
    ...getTypeReferencesInRange(tokens, returnTypeInfo.startTokenIndex, nameTokenIndex),
    ...parameters.flatMap(({ typeReferences: refs }) => refs),
    ...[...localVariables.values()].flatMap(({ typeReferences: refs }) =>
      refs.map((reference) => ({
        ...reference,
        tokenIndex: reference.tokenIndex + methodBodyStart + 1
      }))
    ),
    ...getConstructorTypeReferences(tokens, methodBodyStart, bodyEnd)
  ];
  const addedModelVariables = findAddedModelVariables(methodBody).map(
    ([attributeName, variableName, tokenIndex]) =>
      [attributeName, variableName, tokenIndex + methodBodyStart + 1] as [string, string, number]
  );
  const returnedViews = findReturnedViews(methodBody);
  const primaryView = returnedViews[0];
  const viewName = primaryView?.name;
  const viewNames = returnedViews.map(({ name }) => name);
  const viewNameOffsets = primaryView ? { start: primaryView.start, end: primaryView.end } : undefined;
  const viewTargets = returnedViews.map((v) => ({ name: v.name, start: v.start, end: v.end }));
  const modelAnnotation = annotations.find(({ name }) => name === "ModelAttribute");
  const javadoc = tokens.slice(memberStart, nameTokenIndex).find((t) => t.leadingJavadoc)?.leadingJavadoc;

  return {
    kind: "method",
    name,
    returnType: returnTypeInfo.typeName,
    nameTokenIndex,
    annotations,
    parameters,
    localVariables,
    localVariablePositions,
    modelAttributeName: modelAnnotation?.stringArguments[0] ?? (modelAnnotation ? name : undefined),
    addedModelVariables,
    viewName,
    viewNames,
    viewNameOffsets,
    viewTargets,
    typeReferences,
    ...(javadoc !== undefined && { javadoc })
  };
}

function parseField(
  tokens: readonly Token[],
  start: number,
  end: number
): Extract<ClassMember, { kind: "field" }> | undefined {
  if (start >= end) return undefined;

  let equalsIndex = -1;
  let pDepth = 0;
  let bDepth = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i].text;
    if (t === "(") pDepth += 1;
    else if (t === ")") pDepth -= 1;
    else if (t === "[") bDepth += 1;
    else if (t === "]") bDepth -= 1;
    else if (t === "=" && pDepth === 0 && bDepth === 0) {
      equalsIndex = i;
      break;
    }
  }

  const searchEnd = equalsIndex >= 0 ? equalsIndex : end;
  let nameTokenIndex = searchEnd - 1;
  while (nameTokenIndex >= start && !isIdentifier(tokens[nameTokenIndex])) {
    nameTokenIndex -= 1;
  }
  if (nameTokenIndex <= start) return undefined;

  if (tokens[nameTokenIndex + 1]?.text === "(") return undefined;
  if (tokens.slice(start, nameTokenIndex).some(({ text }) => text === "return")) return undefined;

  const typeInfo = findDeclaredTypeInfo(tokens, start, nameTokenIndex);
  if (!typeInfo) return undefined;
  const javadoc = tokens.slice(start, nameTokenIndex).find((t) => t.leadingJavadoc)?.leadingJavadoc;

  return {
    kind: "field",
    name: tokens[nameTokenIndex].text,
    typeName: typeInfo.typeName,
    nameTokenIndex,
    typeReferences: getTypeReferencesInRange(tokens, typeInfo.startTokenIndex, nameTokenIndex),
    ...(javadoc !== undefined && { javadoc })
  };
}

function parseParameters(tokens: readonly Token[], start: number, end: number): ParsedParameter[] {
  const parameters: ParsedParameter[] = [];
  let parameterStart = start;
  let nesting = 0;
  const segments: [number, number][] = [];

  for (let index = start; index <= end; index += 1) {
    const text = tokens[index]?.text;
    if (text === "<" || text === "(" || text === "[") nesting += 1;
    if (text === ">" || text === ")" || text === "]") nesting -= 1;
    if ((text === "," && nesting === 0) || index === end) {
      segments.push([parameterStart, index]);
      parameterStart = index + 1;
    }
  }

  for (const [segmentStart, segmentEnd] of segments) {
    const nameTokenIndex = segmentEnd - 1;
    if (nameTokenIndex < segmentStart || !isIdentifier(tokens[nameTokenIndex])) continue;
    const typeInfo = findDeclaredTypeInfo(tokens, segmentStart, nameTokenIndex);
    if (!typeInfo) continue;
    const annotations = readAnnotations(tokens, segmentStart, nameTokenIndex);
    const modelAnnotation = annotations.find(({ name }) => name === "ModelAttribute");
    const javadoc = tokens.slice(segmentStart, nameTokenIndex).find((t) => t.leadingJavadoc)?.leadingJavadoc;
    parameters.push({
      name: tokens[nameTokenIndex].text,
      typeName: typeInfo.typeName,
      modelAttributeName: modelAnnotation?.stringArguments[0] ?? (modelAnnotation ? tokens[nameTokenIndex].text : undefined),
      modelAttributeOffset: modelAnnotation?.stringArgumentOffsets[0]
        ? tokens[modelAnnotation.stringArgumentOffsets[0]]?.start
        : undefined,
      nameTokenIndex,
      typeReferences: getTypeReferencesInRange(tokens, typeInfo.startTokenIndex, nameTokenIndex),
      ...(javadoc !== undefined && { javadoc })
    });
  }

  return parameters;
}

interface EnumConstant {
  readonly name: string;
  readonly tokenIndex: number;
  readonly javadoc?: string;
}

function parseEnumConstants(
  tokens: readonly Token[],
  start: number,
  end: number
): EnumConstant[] {
  const constants: EnumConstant[] = [];
  let index = start;

  while (index < end) {
    const token = tokens[index];
    if (token.text === ";") break;

    // Skip annotations @...
    if (token.text === "@") {
      index += 1;
      if (index < end && tokens[index].kind === "identifier") index += 1;
      if (index < end && tokens[index].text === "(") {
        const closeParen = findMatching(tokens, index, "(", ")");
        index = closeParen >= 0 ? closeParen + 1 : index + 1;
      }
      continue;
    }

    if (token.kind === "identifier") {
      if (["public", "protected", "private", "static", "final", "abstract", "default"].includes(token.text)) {
        break;
      }
      const constantName = token.text;
      const tokenIndex = index;
      const javadoc = token.leadingJavadoc;
      constants.push({ name: constantName, tokenIndex, ...(javadoc !== undefined && { javadoc }) });

      index += 1;
      // Skip arguments (arg1, arg2)
      if (index < end && tokens[index].text === "(") {
        const closeParen = findMatching(tokens, index, "(", ")");
        index = closeParen >= 0 ? closeParen + 1 : index + 1;
      }
      // Skip constant class body { ... }
      if (index < end && tokens[index].text === "{") {
        const closeBrace = findMatching(tokens, index, "{", "}");
        index = closeBrace >= 0 ? closeBrace + 1 : index + 1;
      }

      if (index < end && tokens[index].text === ",") {
        index += 1;
      } else if (index < end && tokens[index].text === ";") {
        break;
      }
    } else {
      index += 1;
    }
  }

  return constants;
}

function findLocalVariables(
  body: readonly Token[]
): Map<string, {
  readonly typeName: string;
  readonly expression?: string;
  readonly tokenIndex: number;
  readonly typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
}> {
  const variables = new Map<string, {
    typeName: string;
    expression?: string;
    tokenIndex: number;
    typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[];
  }>();
  let statementStart = 0;
  let pDepth = 0;
  let bDepth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const text = body[i].text;
    if (text === "(") pDepth += 1;
    else if (text === ")") pDepth -= 1;
    else if (text === "[") bDepth += 1;
    else if (text === "]") bDepth -= 1;
    else if (text === "{" || text === "}") {
      statementStart = i + 1;
    } else if (text === ";" && pDepth === 0 && bDepth === 0) {
      statementStart = i + 1;
    } else if (text === "=" && pDepth === 0 && bDepth === 0 && body[i - 1] && body[i + 1]?.text !== "=") {
      const nameIndex = i - 1;
      if (isIdentifier(body[nameIndex])) {
        const varName = body[nameIndex].text;
        const typeInfo = findDeclaredTypeInfo(body, statementStart, nameIndex);
        let typeName = typeInfo?.typeName;
        let expression: string | undefined;
        let typeReferences: readonly { readonly typeName: string; readonly tokenIndex: number }[] = [];
        if (typeName === "var") {
          if (body[i + 1]?.text === "new" && isIdentifier(body[i + 2])) {
            typeName = body[i + 2].text;
          } else {
            const semi = body.findIndex((t, idx) => idx > i && t.text === ";" && pDepth === 0);
            if (semi > i + 1) {
              expression = javaExpressionFromTokens(body.slice(i + 1, semi));
              typeReferences = getStaticFactoryTypeReferences(body, i + 1, semi);
            }
          }
        }
        if (typeInfo && typeInfo.typeName !== "var") {
          typeReferences = getTypeReferencesInRange(body, typeInfo.startTokenIndex, nameIndex);
        }
        if (typeName) {
          variables.set(varName, {
            typeName,
            expression,
            tokenIndex: nameIndex,
            typeReferences
          });
        }
      }
    }
  }
  return variables;
}

function findDeclaredType(tokens: readonly Token[], start: number, nameTokenIndex: number): string | undefined {
  return findDeclaredTypeInfo(tokens, start, nameTokenIndex)?.typeName;
}

function findDeclaredTypeInfo(
  tokens: readonly Token[],
  start: number,
  nameTokenIndex: number
): { readonly typeName: string; readonly startTokenIndex: number } | undefined {
  const ignored = new Set([
    "public", "protected", "private", "static", "final", "abstract", "synchronized",
    "volatile", "transient", "default", "native"
  ]);
  let genericDepth = 0;
  let typeEnd = -1;
  for (let index = nameTokenIndex - 1; index >= start; index -= 1) {
    const text = tokens[index].text;
    if (text === ">") {
      genericDepth += 1;
      if (typeEnd < 0) typeEnd = index;
    } else if (text === "<") {
      genericDepth -= 1;
    } else if (genericDepth === 0) {
      const token = tokens[index];
      if (token.kind === "identifier" && !ignored.has(token.text)) {
        if (tokens[index - 1]?.text === "@") continue;
        if (typeEnd >= 0) {
          return {
            typeName: tokens.slice(index, nameTokenIndex).map(({ text }) => text).join(""),
            startTokenIndex: index
          };
        }
        if (nameTokenIndex - 1 > index && tokens[nameTokenIndex - 1].text === "]") {
          return {
            typeName: tokens.slice(index, nameTokenIndex).map(({ text }) => text).join(""),
            startTokenIndex: index
          };
        }
        return { typeName: token.text, startTokenIndex: index };
      }
    }
  }
  return undefined;
}

function getTypeReferencesInRange(
  tokens: readonly Token[],
  start: number,
  end: number
): { readonly typeName: string; readonly tokenIndex: number }[] {
  const references: { typeName: string; tokenIndex: number }[] = [];
  for (let index = start; index < end; index += 1) {
    if (tokens[index].kind !== "identifier" || tokens[index - 1]?.text === "@") continue;
    let lastIndex = index;
    while (tokens[lastIndex + 1]?.text === "." && tokens[lastIndex + 2]?.kind === "identifier") {
      lastIndex += 2;
    }
    const typeName = tokens.slice(index, lastIndex + 1).map(({ text }) => text).join("");
    if (!isPrimitiveJavaType(typeName)) references.push({ typeName, tokenIndex: lastIndex });
    index = lastIndex;
  }
  return references;
}

function getStaticFactoryTypeReferences(
  tokens: readonly Token[],
  start: number,
  end: number
): { readonly typeName: string; readonly tokenIndex: number }[] {
  const references: { readonly typeName: string; readonly tokenIndex: number }[] = [];
  for (let index = start; index + 3 < end; index += 1) {
    if (
      tokens[index].kind !== "identifier" ||
      !/^[A-Z]/.test(tokens[index].text) ||
      tokens[index + 1]?.text !== "." ||
      tokens[index + 2]?.kind !== "identifier" ||
      tokens[index + 3]?.text !== "("
    ) continue;
    references.push({ typeName: tokens[index].text, tokenIndex: index });
  }
  return references;
}

function getConstructorTypeReferences(
  tokens: readonly Token[],
  methodBodyStart: number,
  bodyEnd: number
): { readonly typeName: string; readonly tokenIndex: number }[] {
  if (methodBodyStart < 0) return [];
  const references: { typeName: string; tokenIndex: number }[] = [];
  for (let index = methodBodyStart + 1; index < bodyEnd - 1; index += 1) {
    if (tokens[index].text !== "new" || tokens[index + 1].kind !== "identifier") continue;
    let lastIndex = index + 1;
    while (tokens[lastIndex + 1]?.text === "." && tokens[lastIndex + 2]?.kind === "identifier") {
      lastIndex += 2;
    }
    references.push({
      typeName: tokens.slice(index + 1, lastIndex + 1).map(({ text }) => text).join(""),
      tokenIndex: lastIndex
    });
    index = lastIndex;
  }
  return references;
}

function toJavaTypeReferences(
  references: readonly { readonly typeName: string; readonly tokenIndex: number }[],
  uri: string,
  source: string,
  tokens: readonly Token[]
): JavaTypeReference[] {
  return references.map(({ typeName, tokenIndex }) => ({
    uri,
    typeName,
    position: positionAt(source, tokens[tokenIndex].start)
  }));
}

function isPrimitiveJavaType(typeName: string): boolean {
  return new Set(["boolean", "byte", "char", "short", "int", "long", "float", "double", "void"]).has(typeName);
}

function readAnnotations(tokens: readonly Token[], start: number, end: number): Annotation[] {
  const annotations: Annotation[] = [];
  let index = start;
  while (index < end) {
    if (tokens[index].text !== "@" || tokens[index + 1]?.kind !== "identifier") {
      index += 1;
      continue;
    }

    const tokenIndex = index;
    let name = tokens[index + 1].text;
    let nextIndex = index + 2;
    while (tokens[nextIndex]?.text === "." && tokens[nextIndex + 1]?.kind === "identifier") {
      name = tokens[nextIndex + 1].text;
      nextIndex += 2;
    }
    const stringArguments: string[] = [];
    const stringArgumentOffsets: number[] = [];
    if (tokens[nextIndex]?.text === "(") {
      const close = findMatching(tokens, nextIndex, "(", ")");
      if (close > nextIndex) {
        for (let argumentIndex = nextIndex + 1; argumentIndex < close; argumentIndex += 1) {
          if (tokens[argumentIndex].kind === "string") {
            stringArguments.push(tokens[argumentIndex].text);
            stringArgumentOffsets.push(argumentIndex);
          }
        }
        nextIndex = close + 1;
      }
    }
    annotations.push({ name, stringArguments, stringArgumentOffsets, tokenIndex });
    index = nextIndex;
  }
  return annotations;
}

function annotationPaths(annotations: readonly Annotation[], annotationName: string): string[] {
  return annotations
    .filter(({ name }) => name === annotationName)
    .flatMap(({ stringArguments }) => stringArguments)
    .map((route) => route.trim())
    .filter(Boolean);
}

function combinePaths(prefixes: readonly string[], suffixes: readonly string[]): string[] {
  const left = prefixes.length > 0 ? prefixes : [""];
  const right = suffixes.length > 0 ? suffixes : [""];
  return left.flatMap((prefix) => right.map((suffix) => `/${prefix}/${suffix}`.replace(/\/+/g, "/")));
}

function findReturnedViews(
  body: readonly Token[]
): { readonly name: string; readonly start: number; readonly end: number }[] {
  const views: { readonly name: string; readonly start: number; readonly end: number }[] = [];
  const seen = new Set<string>();
  const addView = (name: string, start: number, end: number) => {
    if (name.startsWith("redirect:") || name.startsWith("forward:")) return;
    if (!seen.has(name)) {
      seen.add(name);
      views.push({ name, start, end });
    }
  };

  // 1. Direct return: return "viewName", return ("viewName"), or return new ModelAndView("viewName" ...)
  for (let index = 0; index < body.length - 1; index += 1) {
    if (body[index].text === "return") {
      let nextIndex = index + 1;
      while (nextIndex < body.length && body[nextIndex].text === "(") nextIndex += 1;
      if (body[nextIndex]?.kind === "string") {
        addView(body[nextIndex].text, body[nextIndex].start, body[nextIndex].end);
      }
      if (
        body[nextIndex]?.text === "new" &&
        body[nextIndex + 1]?.text === "ModelAndView" &&
        body[nextIndex + 2]?.text === "(" &&
        body[nextIndex + 3]?.kind === "string"
      ) {
        addView(body[nextIndex + 3].text, body[nextIndex + 3].start, body[nextIndex + 3].end);
      }
    }
  }

  // 2. setViewName("viewName") anywhere in method body
  for (let index = 0; index < body.length - 2; index += 1) {
    if (body[index].text === "setViewName" && body[index + 1].text === "(" && body[index + 2].kind === "string") {
      addView(body[index + 2].text, body[index + 2].start, body[index + 2].end);
    }
  }

  // 3. new ModelAndView("viewName" ...) anywhere in method body
  for (let index = 0; index < body.length - 3; index += 1) {
    if (
      body[index].text === "new" &&
      body[index + 1].text === "ModelAndView" &&
      body[index + 2].text === "(" &&
      body[index + 3].kind === "string"
    ) {
      addView(body[index + 3].text, body[index + 3].start, body[index + 3].end);
    }
  }

  return views;
}

function decapitalize(name: string): string {
  if (!name || name.length === 0) return name;
  if (name.length > 1 && /^[A-Z]{2}/.test(name)) return name;
  return name[0].toLowerCase() + name.slice(1);
}

function findAddedModelVariables(body: readonly Token[]): [string, string, number][] {
  const attributes: [string, string, number][] = [];
  for (let index = 0; index < body.length - 4; index += 1) {
    const isModelAdd = body[index].text === "addAttribute" || body[index].text === "addObject";
    if (!isModelAdd || body[index + 1].text !== "(") continue;
    const callEnd = findMatching(body, index + 1, "(", ")");
    if (callEnd < 0) continue;
    const nameTokenIndex = index + 2;
    if (body[nameTokenIndex].kind !== "string") continue;

    let commaIndex = nameTokenIndex + 1;
    while (commaIndex < callEnd && body[commaIndex].text !== ",") commaIndex += 1;
    if (commaIndex >= callEnd || commaIndex + 1 >= callEnd) continue;

    const expressionTokens = body.slice(commaIndex + 1, callEnd).filter(({ text }) => text !== ";");
    const expression = javaExpressionFromTokens(expressionTokens);
    if (expression) attributes.push([body[nameTokenIndex].text, expression, nameTokenIndex]);
    index = callEnd;
  }
  return attributes;
}

function javaExpressionFromTokens(tokens: readonly Token[]): string {
  return tokens.map(({ text, kind }) =>
    kind === "string" ? JSON.stringify(text) : text
  ).join("");
}

export function inferModelExpressionType(
  expression: string,
  handler: ControllerHandler,
  classesByName: ReadonlyMap<string, JavaClass>
): string | undefined {
  const directType = handler.modelAttributes.get(expression);
  if (directType) return directType;

  const castMatch = /^\(\s*([\w$]+(?:<[\s\S]+>)?)\s*\)/.exec(expression);
  if (castMatch) {
    const rawType = castMatch[1];
    const genericStart = rawType.indexOf("<");
    const className = genericStart < 0 ? rawType : rawType.slice(0, genericStart);
    const qualifiedName = classesByName.get(className)?.qualifiedName ?? className;
    return genericStart < 0
      ? qualifiedName
      : `${qualifiedName}${rawType.slice(genericStart)}`;
  }

  const constructorMatch = /^new\s*([\w$]+(?:<[^>]+>)?)/.exec(expression);
  if (constructorMatch) {
    const rawType = constructorMatch[1];
    const genericStart = rawType.indexOf("<");
    const className = genericStart < 0 ? rawType : rawType.slice(0, genericStart);
    const qualifiedName = classesByName.get(className)?.qualifiedName ?? className;
    return genericStart < 0
      ? qualifiedName
      : `${qualifiedName}${rawType.slice(genericStart)}`;
  }

  // String literal: "value"
  if (/^"[^"]*"$/.test(expression)) {
    return "java.lang.String";
  }

  // Numeric literal: integer / long
  if (/^\d+[Ll]?$/.test(expression)) {
    return /[Ll]$/.test(expression) ? "java.lang.Long" : "java.lang.Integer";
  }

  // Numeric literal: float / double
  if (/^\d+\.?\d*[fFdD]$/.test(expression) || /^\d+\.\d+$/.test(expression)) {
    return /[fF]$/.test(expression) ? "java.lang.Float" : "java.lang.Double";
  }

  // Boolean literal
  if (expression === "true" || expression === "false") {
    return "java.lang.Boolean";
  }

  const collectionFactory = /^(?:(?:java\.util\.)?(List|Set|Collection)\.of|(?:java\.util\.)?Arrays\.asList)\s*\(([\s\S]*)\)$/.exec(expression);
  if (collectionFactory) {
    const [firstArgument] = splitTopLevelArguments(collectionFactory[2] ?? "");
    if (firstArgument) {
      const elementType = inferModelExpressionType(firstArgument, handler, classesByName);
      if (elementType) {
        const collectionType = collectionFactory[1] === "Set"
          ? "Set"
          : collectionFactory[1] === "Collection" ? "Collection" : "List";
        return `${collectionType}<${elementType}>`;
      }
    }
  }

  const tokens = tokenizeJava(expression);
  if (tokens.length === 0) return undefined;
  for (let index = 0; index + 3 < tokens.length; index += 1) {
    const typeToken = tokens[index];
    const methodToken = tokens[index + 2];
    if (
      typeToken?.kind !== "identifier" ||
      !/^[A-Z]/.test(typeToken.text) ||
      tokens[index + 1]?.text !== "." ||
      methodToken?.kind !== "identifier" ||
      tokens[index + 3]?.text !== "("
    ) continue;
    const javaClass = classesByName.get(typeToken.text);
    if (!javaClass) continue;
    const close = findMatching(tokens, index + 3, "(", ")");
    if (close < 0) continue;
    const argumentCount = splitTopLevelArguments(
      expression.slice(tokens[index + 3].end, tokens[close].start)
    ).length;
    const returnType = resolveMethodReturnType(
      javaClass.qualifiedName,
      methodToken.text,
      classesByName,
      argumentCount
    );
    if (returnType) return returnType;
  }

  let tokenIndex = 0;
  if (tokens[tokenIndex]?.text === "this" && tokens[tokenIndex + 1]?.text === ".") {
    tokenIndex += 2;
  }
  const root = tokens[tokenIndex];
  if (!root || root.kind !== "identifier") return undefined;
  tokenIndex += 1;

  const owner = classesByName.get(handler.ownerType);
  let typeName = handler.localTypes?.get(root.text)
    ?? handler.modelAttributes.get(root.text)
    ?? owner?.properties.get(root.text)?.typeName
    ?? (owner ? resolveMethodReturnType(owner.qualifiedName, root.text, classesByName) : undefined);
  if (!typeName) return undefined;

  while (tokenIndex < tokens.length) {
    if (tokens[tokenIndex]?.text !== ".") return undefined;
    const member = tokens[tokenIndex + 1];
    if (!member || member.kind !== "identifier") return undefined;
    tokenIndex += 2;

    const isMethodCall = tokens[tokenIndex]?.text === "(";
    if (isMethodCall) {
      const close = findMatching(tokens, tokenIndex, "(", ")");
      if (close < 0) return undefined;
      const argumentCount = splitTopLevelArguments(
        expression.slice(tokens[tokenIndex].end, tokens[close].start)
      ).length;
      tokenIndex = close + 1;
      const returnType = resolveMethodReturnType(
        typeName,
        member.text,
        classesByName,
        argumentCount
      );
      if (!returnType) return undefined;
      typeName = returnType;
    } else {
      const propertyType = resolvePropertyType(typeName, member.text, classesByName);
      if (!propertyType) return undefined;
      typeName = propertyType;
    }
  }
  return typeName;
}

function splitTopLevelArguments(value: string): string[] {
  const argumentsList: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let genericDepth = 0;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth -= 1;
    else if (character === "<") genericDepth += 1;
    else if (character === ">") genericDepth -= 1;
    else if (character === "," && parenDepth === 0 && genericDepth === 0) {
      argumentsList.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  const lastArgument = value.slice(start).trim();
  if (lastArgument) argumentsList.push(lastArgument);
  return argumentsList;
}

function resolveMethodReturnType(
  typeName: string,
  methodName: string,
  classesByName: ReadonlyMap<string, JavaClass>,
  parameterCount?: number,
  visited = new Set<string>()
): string | undefined {
  const javaClass = findClassByName(typeName, classesByName);
  if (!javaClass || visited.has(javaClass.qualifiedName)) return undefined;
  visited.add(javaClass.qualifiedName);

  const signatures = javaClass.methodSignatures?.get(methodName);
  const matchingSignatures = parameterCount === undefined
    ? signatures
    : signatures?.filter(({ parameterCount: count }) => count === parameterCount);
  const signatureReturnTypes = new Set(matchingSignatures?.map(({ typeName: result }) => result));
  const ownReturnType = signatureReturnTypes?.size === 1
    ? matchingSignatures?.[0]?.typeName
    : signatures === undefined
      ? javaClass.methodReturnTypes.get(methodName)
      : undefined;
  if (ownReturnType) return substituteTypeParameters(ownReturnType, javaClass, typeName);

  for (const superType of getSuperTypeNames(javaClass)) {
    const resolvedSuperType = substituteTypeParameters(superType, javaClass, typeName);
    const returnType = resolveMethodReturnType(
      resolvedSuperType,
      methodName,
      classesByName,
      parameterCount,
      visited
    );
    if (returnType) return returnType;
  }
  return undefined;
}

function resolvePropertyType(
  typeName: string,
  propertyName: string,
  classesByName: ReadonlyMap<string, JavaClass>,
  visited = new Set<string>()
): string | undefined {
  const javaClass = findClassByName(typeName, classesByName);
  if (!javaClass || visited.has(javaClass.qualifiedName)) return undefined;
  visited.add(javaClass.qualifiedName);

  const property = javaClass.properties.get(propertyName);
  if (property) return substituteTypeParameters(property.typeName, javaClass, typeName);

  for (const superType of getSuperTypeNames(javaClass)) {
    const resolvedSuperType = substituteTypeParameters(superType, javaClass, typeName);
    const propertyType = resolvePropertyType(resolvedSuperType, propertyName, classesByName, visited);
    if (propertyType) return propertyType;
  }
  return undefined;
}

function findClassByName(
  typeName: string,
  classesByName: ReadonlyMap<string, JavaClass>
): JavaClass | undefined {
  const rawType = typeName.replace(/<.*>$/, "").trim();
  const simpleName = rawType.split(".").at(-1) ?? rawType;
  return classesByName.get(rawType) ?? classesByName.get(simpleName);
}

function getSuperTypeNames(javaClass: JavaClass): readonly string[] {
  if (javaClass.superTypeNames && javaClass.superTypeNames.length > 0) {
    return javaClass.superTypeNames;
  }
  return javaClass.superClassName ? [javaClass.superClassName] : [];
}

export function substituteTypeParameters(
  memberType: string,
  javaClass: JavaClass,
  declaredType: string
): string {
  const parameters = javaClass.typeParameters ?? [];
  const actualTypes = parseTypeArguments(declaredType);
  if (parameters.length === 0 || actualTypes.length !== parameters.length) return memberType;

  let resolvedType = memberType;
  for (let index = 0; index < parameters.length; index += 1) {
    const parameter = parameters[index];
    const actualType = actualTypes[index];
    if (!parameter || !actualType) continue;
    resolvedType = resolvedType.replace(
      new RegExp(`\\b${escapeJavaRegExp(parameter)}\\b`, "g"),
      actualType
    );
  }
  return resolvedType;
}

function parseTypeArguments(typeName: string): string[] {
  const open = typeName.indexOf("<");
  const close = typeName.lastIndexOf(">");
  if (open < 0 || close <= open) return [];
  const argumentsList: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open + 1; index < close; index += 1) {
    if (typeName[index] === "<") depth += 1;
    else if (typeName[index] === ">") depth -= 1;
    else if (typeName[index] === "," && depth === 0) {
      argumentsList.push(typeName.slice(start, index).trim());
      start = index + 1;
    }
  }
  argumentsList.push(typeName.slice(start, close).trim());
  return argumentsList;
}

function escapeJavaRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readPackageName(tokens: readonly Token[]): string {
  const packageIndex = tokens.findIndex(({ text }) => text === "package");
  if (packageIndex < 0) return "";
  return tokens.slice(packageIndex + 1, tokens.findIndex((token, index) => index > packageIndex && token.text === ";"))
    .map(({ text }) => text)
    .join("");
}

function readSuperTypeNames(tokens: readonly Token[], start: number, end: number): string[] {
  const superTypes: string[] = [];
  let angleDepth = 0;
  let collecting = false;
  let currentType: string[] = [];
  const addCurrentType = (): void => {
    const typeName = currentType.join("");
    if (typeName) superTypes.push(typeName);
    currentType = [];
  };

  for (let index = start; index < end; index += 1) {
    const text = tokens[index]?.text;
    if (text === "<") {
      angleDepth += 1;
      if (collecting) currentType.push(text);
    } else if (text === ">") {
      angleDepth -= 1;
      if (collecting) currentType.push(text);
    } else if (angleDepth === 0 && ["extends", "implements", "permits"].includes(text ?? "")) {
      if (collecting) addCurrentType();
      collecting = text !== "permits";
    } else if (collecting && angleDepth === 0 && text === ",") {
      addCurrentType();
    } else if (collecting && text !== undefined) {
      currentType.push(text);
    }
  }
  if (collecting) addCurrentType();
  return superTypes;
}

function declarationStart(tokens: readonly Token[], declarationIndex: number): number {
  for (let index = declarationIndex - 1; index >= 0; index -= 1) {
    if (tokens[index].text === ";" || tokens[index].text === "}" || tokens[index].text === "{") {
      return index + 1;
    }
  }
  return 0;
}

function findEnclosingTypeNames(tokens: readonly Token[], declarationIndex: number): string[] {
  const enclosingTypes: { readonly index: number; readonly name: string }[] = [];
  for (let index = 0; index < declarationIndex; index += 1) {
    if (!["class", "record", "enum", "interface"].includes(tokens[index].text)) continue;
    const name = tokens[index + 1];
    if (!name || name.kind !== "identifier") continue;
    const bodyStart = findNextToken(tokens, index + 2, "{");
    if (bodyStart < 0 || bodyStart >= declarationIndex) continue;
    const bodyEnd = findMatching(tokens, bodyStart, "{", "}");
    if (bodyEnd > declarationIndex) enclosingTypes.push({ index, name: name.text });
  }
  return enclosingTypes.sort((left, right) => left.index - right.index).map(({ name }) => name);
}

function getterPropertyName(methodName: string): string | undefined {
  const suffix = methodName.startsWith("get")
    ? methodName.slice(3)
    : methodName.startsWith("is")
      ? methodName.slice(2)
      : "";
  if (!suffix || suffix.length === 0) return undefined;
  return suffix[0].toLowerCase() + suffix.slice(1);
}

function isSimpleJavaType(typeName: string): boolean {
  return new Set([
    "String", "Integer", "Long", "Double", "Float", "Boolean", "Byte", "Short", "Character",
    "Date", "UUID", "BigDecimal", "BigInteger", "LocalDate", "LocalTime", "LocalDateTime",
    "OffsetDateTime", "ZonedDateTime", "Instant"
  ]).has(typeName);
}

function isSpringInfrastructureType(typeName: string): boolean {
  return new Set([
    "Model", "ModelMap", "BindingResult", "Errors", "RedirectAttributes",
    "HttpServletRequest", "HttpServletResponse", "Principal", "Authentication",
    "ServletRequest", "ServletResponse", "UriComponentsBuilder"
  ]).has(typeName.split(".").at(-1) ?? typeName);
}

export function cleanJavadoc(raw: string): string {
  return raw
    .replace(/^\/\*\*+/, "")
    .replace(/\*+\/$/, "")
    .split("\n")
    .map((line) => line.trim().replace(/^\*\s?/, ""))
    .join("\n")
    .trim();
}

function tokenizeJava(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let pendingJavadoc: string | undefined;

  while (index < source.length) {
    const start = index;
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const isJavadoc = source[index + 2] === "*" && source[index + 3] !== "/";
      const commentStart = index;
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      const commentEnd = Math.min(source.length, index + 2);
      index = commentEnd;
      if (isJavadoc) {
        pendingJavadoc = cleanJavadoc(source.slice(commentStart, commentEnd));
      }
      continue;
    }

    const javadocToAttach = pendingJavadoc;
    pendingJavadoc = undefined;

    if (character === '"' || character === "'") {
      const quote = character;
      index += 1;
      let value = "";
      while (index < source.length) {
        if (source[index] === "\\" && index + 1 < source.length) {
          value += source[index + 1];
          index += 2;
        } else if (source[index] === quote) {
          index += 1;
          break;
        } else {
          value += source[index];
          index += 1;
        }
      }
      if (quote === '"') {
        tokens.push({
          text: value,
          kind: "string",
          start,
          end: index,
          ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
        });
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      index += 1;
      while (index < source.length && /[\w$]/.test(source[index])) index += 1;
      tokens.push({
        text: source.slice(start, index),
        kind: "identifier",
        start,
        end: index,
        ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
      });
      continue;
    }
    tokens.push({
      text: character,
      kind: "symbol",
      start,
      end: ++index,
      ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
    });
  }
  return tokens;
}

function findMatching(tokens: readonly Token[], start: number, open: string, close: string): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].text === open) depth += 1;
    if (tokens[index].text === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findNextToken(tokens: readonly Token[], start: number, target: string): number {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].text === target) return index;
    if (tokens[index].text === ";") return -1;
  }
  return -1;
}

function isIdentifier(token: Token | undefined): token is Token {
  return token?.kind === "identifier";
}

function positionAt(source: string, offset: number): SourcePosition {
  const before = source.slice(0, offset);
  const line = before.split("\n");
  return { line: line.length - 1, character: line[line.length - 1].length };
}

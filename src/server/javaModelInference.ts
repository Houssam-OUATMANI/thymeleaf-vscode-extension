import type { ControllerHandler, JavaClass } from "./javaIndexer";
import { findMatching, tokenizeJava } from "./javaTokenizer";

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

  if (/^"[^"]*"$/.test(expression)) {
    return "java.lang.String";
  }

  if (/^\d+[Ll]?$/.test(expression)) {
    return /[Ll]$/.test(expression) ? "java.lang.Long" : "java.lang.Integer";
  }

  if (/^\d+\.?\d*[fFdD]$/.test(expression) || /^\d+\.\d+$/.test(expression)) {
    return /[fF]$/.test(expression) ? "java.lang.Float" : "java.lang.Double";
  }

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

export function splitTopLevelArguments(value: string): string[] {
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

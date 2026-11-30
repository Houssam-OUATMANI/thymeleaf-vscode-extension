import { Location, Position, Range, SymbolInformation, SymbolKind } from "vscode-languageserver/node";
import { ProjectIndex } from "../projectIndex";

const MAX_WORKSPACE_SYMBOLS = 100;

export function provideWorkspaceSymbols(
  query: string,
  index: ProjectIndex
): SymbolInformation[] {
  const normalizedQuery = query.trim().toLowerCase();
  const symbols: SymbolInformation[] = [];

  // 1. Spring controller routes
  for (const handler of index.controllerHandlers) {
    const controllerShort = handler.ownerType.split(".").at(-1) ?? handler.ownerType;
    for (const route of handler.routePaths) {
      if (normalizedQuery && !route.toLowerCase().includes(normalizedQuery) && !controllerShort.toLowerCase().includes(normalizedQuery)) {
        continue;
      }
      const pos = Position.create(handler.position.line, handler.position.character);
      symbols.push({
        name: route,
        kind: SymbolKind.Interface,
        containerName: `${controllerShort}.${handler.name}()`,
        location: Location.create(handler.uri, Range.create(pos, pos))
      });
      if (symbols.length >= MAX_WORKSPACE_SYMBOLS) return symbols;
    }
  }

  // 2. Thymeleaf fragments
  for (const template of index.templates) {
    for (const fragment of template.fragments) {
      const label = `${template.name} :: ${fragment.name}`;
      if (normalizedQuery && !label.toLowerCase().includes(normalizedQuery)) continue;
      const pos = Position.create(fragment.position.line, fragment.position.character);
      symbols.push({
        name: label,
        kind: SymbolKind.Function,
        containerName: `${template.name}.html`,
        location: Location.create(template.uri, Range.create(pos, pos))
      });
      if (symbols.length >= MAX_WORKSPACE_SYMBOLS) return symbols;
    }
  }

  // 3. i18n message keys
  for (const prop of index.getAllMessageProperties()) {
    if (normalizedQuery && !prop.key.toLowerCase().includes(normalizedQuery)) continue;
    const pos = Position.create(prop.position.line, prop.position.character);
    symbols.push({
      name: prop.key,
      kind: SymbolKind.String,
      containerName: "messages.properties",
      location: Location.create(prop.uri, Range.create(pos, pos))
    });
    if (symbols.length >= MAX_WORKSPACE_SYMBOLS) return symbols;
  }

  return symbols;
}

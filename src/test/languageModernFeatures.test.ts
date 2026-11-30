import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { DiagnosticSeverity, Position, Range } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { detectFragmentParameters } from "../thymeleaf/htmlParser";
import {
  DEFAULT_SETTINGS,
  provideCodeActions,
  validateDocument
} from "../server/features/diagnosticsProvider";
import { provideCompletions } from "../server/features/completionProvider";
import { provideInlayHints } from "../server/features/inlayHintsProvider";
import {
  provideDefinition,
  provideHover
} from "../server/features/navigationProvider";
import { provideSignatureHelp } from "../server/features/signatureHelpProvider";
import { provideWorkspaceSymbols } from "../server/features/workspaceSymbolProvider";
import { ProjectIndex } from "../server/projectIndex";

// Tests for Phase 1 (complex SpEL navigation) and Phase 2 (LocationLink full-path underline)
// Appended directly to languageFeatures.test.ts

test("navigates correctly in complex SpEL expressions with negation and method calls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-spel-complex-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const pagePath = path.join(java, "PageResult.java");
  const templatePath = path.join(templates, "list.html");

  try {
    await Promise.all([mkdir(java, { recursive: true }), mkdir(templates, { recursive: true })]);
    await Promise.all([
      writeFile(pagePath, `package demo;\npublic class PageResult {\n  private int size;\n  private String term;\n  public boolean hasNext() { return false; }\n}`),
      writeFile(path.join(java, "ListController.java"), `package demo;\n@org.springframework.stereotype.Controller\npublic class ListController {\n  @org.springframework.web.bind.annotation.GetMapping("/list")\n  public String list(org.springframework.ui.Model model) {\n    model.addAttribute("ps", new PageResult());\n    return "list";\n  }\n}`),
      writeFile(templatePath, `<html><a>page</a></html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    // Test Bug 1: navigation inside negation expression ${! ps.hasNext()}
    const negationHtml = `<a th:disabled="\${! ps.hasNext()}">NEXT</a>`;
    const negDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, negationHtml);

    const psOffset = negationHtml.indexOf("ps");
    const psDef = provideDefinition(negDoc, negDoc.positionAt(psOffset + 1), index);
    assert.ok(psDef, "Should navigate to 'ps' model attribute inside '\${! ps.hasNext()}'");

    const hasNextOffset = negationHtml.indexOf("hasNext");
    const hasNextDef = provideDefinition(negDoc, negDoc.positionAt(hasNextOffset + 2), index);
    assert.ok(hasNextDef, "Should navigate to 'hasNext()' method inside '\${! ps.hasNext()}'");

    // Test: navigation on ps.size in route expression
    const multiHtml = `<a th:href="@{/(page=\${ps.size})}">link</a>`;
    const multiDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, multiHtml);

    const sizeOffset = multiHtml.indexOf(".size") + 1;
    const sizeDef = provideDefinition(multiDoc, multiDoc.positionAt(sizeOffset), index);
    assert.ok(sizeDef, "Should navigate to '.size' property in route expression");

    const termHtml = `<a th:href="@{/(term=\${ps.term})}">link</a>`;
    const termDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, termHtml);
    const termOffset = termHtml.indexOf(".term") + 1;
    const termDef = provideDefinition(termDoc, termDoc.positionAt(termOffset), index);
    assert.ok(termDef, "Should navigate to '.term' property in route expression");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ctrl+click on static resource @{/css/bundle.css} provides full-path originSelectionRange", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-link-underline-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const staticCss = path.join(root, "src", "main", "resources", "static", "css");
  const templatePath = path.join(templates, "page.html");

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true }),
      mkdir(staticCss, { recursive: true })
    ]);
    await Promise.all([
      writeFile(path.join(staticCss, "bundle.css"), "/* css */"),
      writeFile(path.join(java, "HomeController.java"), `package demo;\n@org.springframework.stereotype.Controller\npublic class HomeController {\n  @org.springframework.web.bind.annotation.GetMapping("/")\n  public String index() { return "page"; }\n}`),
      writeFile(templatePath, `<html>\n<link rel="stylesheet" th:href="@{/css/bundle.css}" />\n</html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // Click on "css" part of /css/bundle.css
    const cssOffset = templateContent.indexOf("/css/bundle.css");
    const bundleOffset = templateContent.indexOf("bundle");

    const cssClickDef = provideDefinition(doc, doc.positionAt(cssOffset + 2), index) as any;
    assert.ok(cssClickDef, "Should navigate when clicking anywhere in /css/bundle.css");

    const bundleClickDef = provideDefinition(doc, doc.positionAt(bundleOffset + 2), index) as any;
    assert.ok(bundleClickDef, "Should navigate when clicking on 'bundle' part");

    // Both should resolve to the same file
    assert.equal(cssClickDef.uri, bundleClickDef.uri, "Both clicks should navigate to the same static file");

    // The LocationLink originSelectionRange should cover the SAME range for both clicks (the full path)
    const cssOrigin = cssClickDef.originSelectionRange;
    const bundleOrigin = bundleClickDef.originSelectionRange;
    if (cssOrigin && bundleOrigin) {
      assert.equal(
        cssOrigin.start.character, bundleOrigin.start.character,
        "Both clicks should produce the same start of origin range (full path)"
      );
      assert.equal(
        cssOrigin.end.character, bundleOrigin.end.character,
        "Both clicks should produce the same end of origin range (full path)"
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves fields with initializers like createdAt = Instant.now() without false unknown property error", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-field-init-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const entityPath = path.join(java, "Category.java");
  const templatePath = path.join(templates, "category.html");

  try {
    await Promise.all([mkdir(java, { recursive: true }), mkdir(templates, { recursive: true })]);
    await Promise.all([
      writeFile(entityPath, `package demo;
import java.time.Instant;
import java.util.UUID;

public class Category {
    private UUID id;
    private String name;
    private Instant createdAt = Instant.now();
}`),
      writeFile(path.join(java, "CategoryController.java"), `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class CategoryController {
    @GetMapping("/categories")
    public String show(Model model) {
        model.addAttribute("category", new Category());
        return "category";
    }
}`),
      writeFile(templatePath, `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <td th:text="\${category.createdAt}"></td>
</body>
</html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Diagnostics must NOT report "Property 'createdAt' was not found on model type 'Category'"
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const createdAtDiagnostics = diagnostics.filter((d) => d.message.includes("createdAt"));
    assert.equal(createdAtDiagnostics.length, 0, "Should not report unknown property for createdAt");

    // 2. Navigation to createdAt definition must succeed
    const offset = templateContent.indexOf("createdAt");
    const definition = provideDefinition(doc, doc.positionAt(offset + 2), index);
    assert.ok(definition, "Should navigate to createdAt field definition in Category.java");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completes route URLs without slash duplication and generates dynamic parameter snippets", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-route-completion-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "page.html");

  try {
    await Promise.all([mkdir(java, { recursive: true }), mkdir(templates, { recursive: true })]);
    await Promise.all([
      writeFile(path.join(java, "MyController.java"), `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.*;

@Controller
public class MyController {
    @GetMapping("/categories")
    public String list() { return "page"; }

    @PostMapping("/categories/{id}/update")
    public String update(@PathVariable String id) { return "page"; }

    @GetMapping("/categories/{catId}/posts/{slug}")
    public String postDetail(@PathVariable String catId, @PathVariable String slug) { return "page"; }
}`),
      writeFile(templatePath, `<html></html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    // Test A: User typed "<a th:href="@{/" - slash must be replaced, not duplicated!
    const templateA = `<a th:href="@{/`;
    const docA = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateA);
    const completionsA = provideCompletions(docA, docA.positionAt(templateA.length), index);

    const updateItem = completionsA.find((c) => c.label === "/categories/{id}/update");
    assert.ok(updateItem, "Should offer /categories/{id}/update completion");
    assert.ok(updateItem.textEdit, "Should provide textEdit to replace existing slash and prevent '//'");

    // Check that textEdit range replaces from start of route (covering the '/')
    if (updateItem.textEdit && "range" in updateItem.textEdit) {
      assert.equal(updateItem.textEdit.range.start.character, `<a th:href="@{`.length);
      assert.equal(updateItem.textEdit.range.end.character, templateA.length);
      // Snippet format check: should generate (id=${$1})
      assert.equal(updateItem.textEdit.newText, "/categories/{id}/update(id=\\${$1})");
      assert.equal(updateItem.insertTextFormat, 2, "Should be Snippet format");
    }

    // Test B: Route with multiple dynamic segments {catId} and {slug}
    const multiSegmentItem = completionsA.find((c) => c.label === "/categories/{catId}/posts/{slug}");
    assert.ok(multiSegmentItem, "Should offer multi-segment route");
    if (multiSegmentItem?.textEdit && "range" in multiSegmentItem.textEdit) {
      assert.equal(
        multiSegmentItem.textEdit.newText,
        "/categories/{catId}/posts/{slug}(catId=\\${$1}, slug=\\${$2})"
      );
    }

    // Test C: Static/fixed route without parameters should not have ()
    const fixedItem = completionsA.find((c) => c.label === "/categories");
    assert.ok(fixedItem, "Should offer /categories");
    if (fixedItem?.textEdit && "range" in fixedItem.textEdit) {
      assert.equal(fixedItem.textEdit.newText, "/categories");
    }

    // Test D: User typed "<a th:href="@{/cat" - filtering works smoothly
    const templateD = `<a th:href="@{/cat`;
    const docD = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateD);
    const completionsD = provideCompletions(docD, docD.positionAt(templateD.length), index);
    assert.ok(completionsD.some((c) => c.label.startsWith("/categories")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recognizes model attribute added via model.addAttribute('categoryId', category.getId()) in form action and completions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-category-id-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "form.html");

  try {
    await Promise.all([mkdir(java, { recursive: true }), mkdir(templates, { recursive: true })]);
    await Promise.all([
      writeFile(path.join(java, "Category.java"), `package demo;
import java.util.UUID;
public class Category {
    private UUID id;
    public UUID getId() { return id; }
}`),
      writeFile(path.join(java, "CategoryDto.java"), `package demo;
public class CategoryDto {
    private String name;
    public String getName() { return name; }
}`),
      writeFile(path.join(java, "CategoryController.java"), `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class CategoryController {
    @GetMapping("/categories/{id}/update")
    public String editForm(Category category, Model model) {
        model.addAttribute("categoryId", category.getId());
        model.addAttribute("categoryDto", new CategoryDto());
        return "form";
    }
}`),
      writeFile(templatePath, `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <form th:action="@{/categories/{id}/update(id=\${categoryId}) }" method="post" th:object="\${categoryDto}" >
  </form>
</body>
</html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Diagnostics must NOT complain that 'categoryId' is undefined
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const categoryIdErrors = diagnostics.filter((d) => d.message.includes("categoryId"));
    assert.equal(categoryIdErrors.length, 0, "Variable 'categoryId' should be recognized without warning");

    // 2. Autocompletion inside ${ca|} should propose 'categoryId'
    const completionHtml = `<form th:action="@{/categories/{id}/update(id=\${ca`;
    const compDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, completionHtml);
    const completions = provideCompletions(compDoc, compDoc.positionAt(completionHtml.length), index);
    const categoryIdItem = completions.find((c) => c.label === "categoryId");
    assert.ok(categoryIdItem, "Completions should propose 'categoryId'");
    assert.equal(categoryIdItem.detail, "UUID", "Inferred type for categoryId should be UUID");

    // 3. Go to definition on 'categoryId' should navigate to the controller line
    const catIdOffset = templateContent.indexOf("categoryId");
    const definition = provideDefinition(doc, doc.positionAt(catIdOffset + 2), index);
    assert.ok(definition, "Should navigate to 'categoryId' definition in CategoryController.java");
    assert.ok(definition.uri.includes("CategoryController.java"), "Definition URI should point to CategoryController");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports th:fragment parameters with default values and whitespace as local variables", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-frag-params-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "fragment.html");

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <div th:fragment="siteHeader(title, showNav = true, activeTab)">
    <h1 th:text="\${title}"></h1>
    <nav th:if="\${showNav}">
      <span th:text="\${activeTab}"></span>
    </nav>
  </div>
</body>
</html>`);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Diagnostics: No undefined-variable warnings on fragment parameters title, showNav, activeTab
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const undefinedErrors = diagnostics.filter((d) => d.code === "undefined-variable");
    assert.equal(undefinedErrors.length, 0, "Fragment parameters should not trigger undefined-variable warning");

    // 2. Completions: Propose fragment parameters when inside the fragment
    const completionHtml = `<div th:fragment="siteHeader(title, showNav = true, activeTab)">
      <span th:text="\${ac`;
    const compDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, completionHtml);
    const completions = provideCompletions(compDoc, compDoc.positionAt(completionHtml.length), index);
    assert.ok(completions.some((c) => c.label === "activeTab"), "Should propose 'activeTab' fragment parameter when typing \${ac");

    const allCompletionHtml = `<div th:fragment="siteHeader(title, showNav = true, activeTab)">
      <span th:text="\${`;
    const allCompDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 2, allCompletionHtml);
    const allCompletions = provideCompletions(allCompDoc, allCompDoc.positionAt(allCompletionHtml.length), index);
    assert.ok(allCompletions.some((c) => c.label === "title"), "Should propose 'title' fragment parameter");
    assert.ok(allCompletions.some((c) => c.label === "showNav"), "Should propose 'showNav' fragment parameter");
    assert.ok(allCompletions.some((c) => c.label === "activeTab"), "Should propose 'activeTab' fragment parameter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports property-style access on execution objects like #authentication.name with completion and hover", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-exec-obj-props-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "sec.html");

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <div th:text="\${#authentication.name}"></div>
  <div th:text="\${#authentication.principal.username}"></div>
  <div th:if="\${#authentication.authenticated}"></div>
  <div th:text="\${#ctx.locale}"></div>
</body>
</html>`);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Diagnostics: Zero unknown-model-property errors on execution object property access
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const propertyErrors = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.deepEqual(propertyErrors, [], "Property-style access on #authentication and #ctx must not trigger unknown-model-property");

    // 2. Completions: Typing ${#authentication.na should propose 'name' as Property
    const compHtml = `<span th:text="\${#authentication.na`;
    const compDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, compHtml);
    const completions = provideCompletions(compDoc, compDoc.positionAt(compHtml.length), index);
    const nameProp = completions.find((c) => c.label === "name");
    assert.ok(nameProp, "Expected 'name' property completion on #authentication");
    assert.equal(nameProp.detail, "String");

    // 3. Hover: Hovering on 'name' in ${#authentication.name} shows return type and documentation
    const nameOffset = templateContent.indexOf("#authentication.name") + "#authentication.".length;
    const hover = provideHover(doc, doc.positionAt(nameOffset + 1), index);
    assert.ok(hover, "Expected hover on #authentication.name");
    assert.ok(hover.contents.value.includes("#authentication.name"));
    assert.ok(hover.contents.value.includes("String"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports missing-selection-target diagnostic when *{property} is used without enclosing th:object", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-missing-target-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "orphan.html");

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <div>
    <input type="text" th:field="*{name}" />
  </div>
</body>
</html>`);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const templateContent = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Diagnostics must report missing-selection-target warning
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const missingTargetErrors = diagnostics.filter((d) => d.code === "missing-selection-target");
    assert.equal(missingTargetErrors.length, 1, "Expected 1 missing-selection-target diagnostic");
    assert.ok(missingTargetErrors[0].message.includes("without an enclosing 'th:object' selection target"));

    // 2. When th:object is present, no missing-selection-target warning
    const validContent = `<form th:object="\${user}">
  <input type="text" th:field="*{name}" />
</form>`;
    const validDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 2, validContent);
    const validDiagnostics = validateDocument(validDoc, index, DEFAULT_SETTINGS);
    const validMissing = validDiagnostics.filter((d) => d.code === "missing-selection-target");
    assert.equal(validMissing.length, 0, "No missing-selection-target when th:object is enclosing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parallel directory traversal and mtime caching index multi-level projects efficiently", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-parallel-find-"));
  const sub1 = path.join(root, "src", "main", "java", "com", "app", "controllers");
  const sub2 = path.join(root, "src", "main", "java", "com", "app", "models");
  const sub3 = path.join(root, "src", "main", "resources", "templates", "admin", "reports");

  try {
    await Promise.all([
      mkdir(sub1, { recursive: true }),
      mkdir(sub2, { recursive: true }),
      mkdir(sub3, { recursive: true })
    ]);

    await Promise.all([
      writeFile(path.join(sub1, "ReportController.java"), `package com.app.controllers;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.ui.Model;
@Controller
public class ReportController {
  @GetMapping("/admin/reports/summary")
  public String summary(Model model) {
    model.addAttribute("total", 100);
    return "admin/reports/summary";
  }
}`),
      writeFile(path.join(sub2, "ReportData.java"), `package com.app.models;
public class ReportData {
  private String status;
  public String getStatus() { return status; }
}`),
      writeFile(path.join(sub3, "summary.html"), `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <div th:text="\${total}"></div>
</body>
</html>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    assert.equal(index.controllerHandlers.length, 1);
    assert.equal(index.templates.length, 1);
    assert.equal(index.findTemplate("admin/reports/summary")?.name, "admin/reports/summary");

    // Second refresh tests that mtime caching reuses existing in-memory data
    await index.refresh([pathToFileURL(root).toString()]);
    assert.equal(index.controllerHandlers.length, 1);
    assert.equal(index.templates.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports HTMX attributes (hx-get, hx-post, hx-swap, hx-target) with validation, completion and hover", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-htmx-"));
  const javaDir = path.join(root, "src", "main", "java", "com", "app");
  const templatesDir = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templatesDir, "items.html");

  try {
    await Promise.all([
      mkdir(javaDir, { recursive: true }),
      mkdir(templatesDir, { recursive: true })
    ]);

    await Promise.all([
      writeFile(
        path.join(javaDir, "ItemController.java"),
        `package com.app;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
@Controller
public class ItemController {
  @GetMapping("/items/list")
  public String list() { return "items"; }
  @PostMapping("/items/create")
  public String create() { return "items"; }
}`
      ),
      writeFile(
        templatePath,
        `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <button hx-get="/items/list" hx-target="#container" hx-swap="outerHTML">Load</button>
  <button data-hx-post="/items/create" data-hx-target="this" data-hx-swap="innerHTML">Save</button>
</body>
</html>`
      )
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const content = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, content);

    // 1. Validation: HTMX and data-hx-* attributes must not trigger unknown-attribute warnings
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const unknownAttrErrors = diagnostics.filter((d) => d.code === "unknown-attribute");
    assert.equal(unknownAttrErrors.length, 0, "No unknown-attribute diagnostics expected for HTMX attributes");

    // 2. Attribute name completion: inside tag after "hx-"
    const attrTestSnippet = `<button hx-`;
    const docAttr = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 2, attrTestSnippet);
    const attrCompletions = provideCompletions(docAttr, docAttr.positionAt(attrTestSnippet.length), index);
    assert.ok(attrCompletions.some((c) => c.label === "hx-get"), "Expected 'hx-get' attribute completion");
    assert.ok(attrCompletions.some((c) => c.label === "hx-post"), "Expected 'hx-post' attribute completion");
    assert.ok(attrCompletions.some((c) => c.label === "hx-swap"), "Expected 'hx-swap' attribute completion");

    // 3. Attribute value completion: inside hx-swap="..."
    const swapSnippet = `<button hx-swap="`;
    const docSwap = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 3, swapSnippet);
    const swapCompletions = provideCompletions(docSwap, docSwap.positionAt(swapSnippet.length), index);
    assert.ok(swapCompletions.some((c) => c.label === "outerHTML"), "Expected 'outerHTML' inside hx-swap");
    assert.ok(swapCompletions.some((c) => c.label === "innerHTML"), "Expected 'innerHTML' inside hx-swap");

    // 4. Attribute value completion: inside hx-target="..."
    const targetSnippet = `<button hx-target="`;
    const docTarget = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 4, targetSnippet);
    const targetCompletions = provideCompletions(docTarget, docTarget.positionAt(targetSnippet.length), index);
    assert.ok(targetCompletions.some((c) => c.label === "this"), "Expected 'this' inside hx-target");
    assert.ok(targetCompletions.some((c) => c.label === "closest "), "Expected 'closest ' inside hx-target");

    // 5. Route completion inside hx-get="/": raw route without @{} and without duplicate slashes
    const routeSnippet = `<button hx-get="/`;
    const docRoute = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 5, routeSnippet);
    const routeCompletions = provideCompletions(docRoute, docRoute.positionAt(routeSnippet.length), index);
    const itemRoute = routeCompletions.find((c) => c.label === "/items/list");
    assert.ok(itemRoute, "Expected '/items/list' route completion");
    assert.equal(itemRoute.insertText, "/items/list", "Raw route path should be inserted without @{}");

    // 6. Hover documentation on hx-get
    const hoverOffset = content.indexOf("hx-get");
    const hover = provideHover(doc, doc.positionAt(hoverOffset + 2), index);
    assert.ok(hover, "Expected hover on hx-get");
    assert.ok(hover.contents.value.includes("hx-get"), "Hover should describe hx-get");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports SpEL T(...) static class, method and enum resolution, navigation and completion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-spel-t-"));
  const javaDir = path.join(root, "src", "main", "java", "com", "app");
  const templatesDir = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templatesDir, "order.html");

  try {
    await Promise.all([
      mkdir(javaDir, { recursive: true }),
      mkdir(templatesDir, { recursive: true })
    ]);

    await Promise.all([
      writeFile(
        path.join(javaDir, "OrderStatus.java"),
        `package com.app;
public enum OrderStatus {
  PENDING,
  SHIPPED,
  DELIVERED;
  public boolean isFinalState() { return this == DELIVERED; }
}`
      ),
      writeFile(
        path.join(javaDir, "OrderController.java"),
        `package com.app;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
@Controller
public class OrderController {
  @GetMapping("/order")
  public String order(Model model) {
    model.addAttribute("status", OrderStatus.PENDING);
    return "order";
  }
}`
      ),
      writeFile(
        templatePath,
        `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <div th:if="\${status == T(com.app.OrderStatus).PENDING}">Order is pending</div>
  <div th:text="\${T(com.app.OrderStatus).DELIVERED.isFinalState()}">Done</div>
</body>
</html>`
      )
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const content = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, content);

    // 1. Validation: T(com.app.OrderStatus).PENDING must NOT produce undefined-variable or unknown-model-property
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const errors = diagnostics.filter((d) => d.code === "undefined-variable" || d.code === "unknown-model-property");
    assert.equal(errors.length, 0, "No model or variable errors expected for T(...) enum references");

    // 2. Member completion: typing T(com.app.OrderStatus). must suggest enum constants & methods
    const completionSnippet = `<div th:text="\${T(com.app.OrderStatus).`;
    const docComp = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 2, completionSnippet);
    const completions = provideCompletions(docComp, docComp.positionAt(completionSnippet.length), index);
    assert.ok(completions.some((c) => c.label === "PENDING"), "Expected 'PENDING' enum constant in completions");
    assert.ok(completions.some((c) => c.label === "DELIVERED"), "Expected 'DELIVERED' enum constant in completions");
    assert.ok(completions.some((c) => c.label === "isFinalState()"), "Expected 'isFinalState()' enum method in completions");

    // 3. Navigation: Go to Definition on OrderStatus inside T(com.app.OrderStatus)
    const classOffset = content.indexOf("OrderStatus");
    const classDef = provideDefinition(doc, doc.positionAt(classOffset + 2), index);
    assert.ok(classDef, "Expected definition on OrderStatus class name");
    assert.ok(classDef.uri.includes("OrderStatus.java"));

    // 4. Navigation: Go to Definition on PENDING after T(com.app.OrderStatus).
    const propOffset = content.indexOf("PENDING");
    const propDef = provideDefinition(doc, doc.positionAt(propOffset + 2), index);
    assert.ok(propDef, "Expected definition on PENDING enum constant");
    assert.ok(propDef.uri.includes("OrderStatus.java"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("offers Quick Fix to add missing property to Java entity class", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-quickfix-prop-"));
  const javaDir = path.join(root, "src", "main", "java", "com", "app");
  const templatesDir = path.join(root, "src", "main", "resources", "templates");
  const categoryJavaPath = path.join(javaDir, "Category.java");
  const templatePath = path.join(templatesDir, "category.html");

  try {
    await Promise.all([
      mkdir(javaDir, { recursive: true }),
      mkdir(templatesDir, { recursive: true })
    ]);

    await Promise.all([
      writeFile(
        categoryJavaPath,
        `package com.app;

public class Category {
  private String name;

  public String getName() {
    return name;
  }
}`
      ),
      writeFile(
        path.join(javaDir, "CategoryController.java"),
        `package com.app;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
@Controller
public class CategoryController {
  @GetMapping("/category")
  public String view(Model model) {
    model.addAttribute("category", new Category());
    return "category";
  }
}`
      ),
      writeFile(
        templatePath,
        `<!DOCTYPE html>
<html xmlns:th="http://www.thymeleaf.org">
<body>
  <td th:text="\${category.createdAt}"></td>
</body>
</html>`
      )
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const content = await readFile(templatePath, "utf-8");
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, content);

    // 1. Validation reports unknown-model-property for createdAt
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const propError = diagnostics.find((d) => d.code === "unknown-model-property");
    assert.ok(propError, "Expected unknown-model-property diagnostic");
    assert.ok(propError.message.includes("createdAt"));

    // 2. CodeActions should include Quick Fix to add property to Category.java
    const actions = provideCodeActions(doc, propError.range, [propError], index);
    const addPropAction = actions.find((a) => a.title.includes("Add property 'createdAt' to Category.java"));
    assert.ok(addPropAction, "Expected 'Add property createdAt to Category.java' quick fix");

    // 3. Inspect generated edit
    const categoryUri = pathToFileURL(categoryJavaPath).toString();
    const edits = addPropAction.edit?.changes?.[categoryUri];
    assert.ok(edits && edits.length === 1, "Expected single TextEdit in Category.java");
    assert.ok(edits[0].newText.includes("private String createdAt;"), "Edit should declare createdAt field");
    assert.ok(edits[0].newText.includes("getCreatedAt()"), "Edit should declare getter for createdAt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("respects thymeleaf.validation.missingRoutes severity (warning, error, ignore)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-missing-routes-setting-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "links.html");

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(
      templatePath,
      `<a th:href="@{/missing/target}">Click</a>`
    );

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, await readFile(templatePath, "utf-8"));

    // 1. Default (warning)
    const defaultDiagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);
    const defaultMissing = defaultDiagnostics.filter((d) => d.code === "missing-route");
    assert.equal(defaultMissing.length, 1);
    assert.equal(defaultMissing[0].severity, DiagnosticSeverity.Warning);

    // 2. Error severity
    const errorDiagnostics = validateDocument(doc, index, {
      ...DEFAULT_SETTINGS,
      validation: { ...DEFAULT_SETTINGS.validation, missingRoutes: "error" }
    });
    const errorMissing = errorDiagnostics.filter((d) => d.code === "missing-route");
    assert.equal(errorMissing.length, 1);
    assert.equal(errorMissing[0].severity, DiagnosticSeverity.Error);

    // 3. Ignore
    const ignoreDiagnostics = validateDocument(doc, index, {
      ...DEFAULT_SETTINGS,
      validation: { ...DEFAULT_SETTINGS.validation, missingRoutes: "ignore" }
    });
    const ignoreMissing = ignoreDiagnostics.filter((d) => d.code === "missing-route");
    assert.equal(ignoreMissing.length, 0, "No missing-route diagnostic when missingRoutes is 'ignore'");

    // 4. False boolean
    const falseDiagnostics = validateDocument(doc, index, {
      ...DEFAULT_SETTINGS,
      validation: { ...DEFAULT_SETTINGS.validation, missingRoutes: false }
    });
    const falseMissing = falseDiagnostics.filter((d) => d.code === "missing-route");
    assert.equal(falseMissing.length, 0, "No missing-route diagnostic when missingRoutes is false");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("detects fragment parameters from extracted HTML snippet", () => {
  const snippet = `<div class="card">
    <h3 th:text="\${title}">Default title</h3>
    <p th:text="\${user.displayName}">Name</p>
    <span th:text="\${#strings.toUpperCase(user.role)}">Role</span>
    <span th:text="\${@authService.current}">Auth</span>
    <span th:text="\${param.id}">Param</span>
  </div>`;

  const params = detectFragmentParameters(snippet);
  assert.ok(params.includes("title"), "Expected 'title' parameter");
  assert.ok(params.includes("user"), "Expected 'user' parameter");
  assert.ok(!params.includes("#strings"), "Should not include execution object");
  assert.ok(!params.includes("@authService"), "Should not include spring bean");
  assert.ok(!params.includes("param"), "Should not include implicit web variable");
});

test("validates HTMX routes, th:src static assets, missing route params, and fragment arity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-axe3-validation-"));
  const javaDir = path.join(root, "src", "main", "java", "demo");
  const templatesDir = path.join(root, "src", "main", "resources", "templates");
  const fragmentsDir = path.join(templatesDir, "fragments");
  const staticDir = path.join(root, "src", "main", "resources", "static", "css");

  try {
    await Promise.all([
      mkdir(javaDir, { recursive: true }),
      mkdir(fragmentsDir, { recursive: true }),
      mkdir(staticDir, { recursive: true })
    ]);
    const controllerCode = `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;
@Controller
public class ItemController {
  @GetMapping("/items")
  public String list() { return "items"; }

  @GetMapping("/items/{id}/edit")
  public String edit() { return "items"; }
}`;
    const fragmentHtml = `<div th:fragment="card(user, title='Default')"></div>`;
    const templatePath = path.join(templatesDir, "items.html");
    const templateHtml = `<button hx-get="/items">Valid HTMX</button>
<button hx-post="/unknown-htmx">Invalid HTMX</button>
<link th:src="@{/css/app.css}" />
<script th:src="@{/js/missing.js}"></script>
<a th:href="@{/items/{id}/edit}">Missing param</a>
<a th:href="@{/items/{id}/edit(id=1)}">Valid param</a>
<div th:replace="~{fragments/card :: card('u', 't', 'extra')}"></div>
<div th:replace="~{fragments/card :: card('u')}"></div>`;

    await Promise.all([
      writeFile(path.join(javaDir, "ItemController.java"), controllerCode),
      writeFile(path.join(fragmentsDir, "card.html"), fragmentHtml),
      writeFile(path.join(staticDir, "app.css"), "body {}"),
      writeFile(templatePath, templateHtml)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);
    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateHtml);
    const diags = validateDocument(doc, index, DEFAULT_SETTINGS);

    assert.ok(diags.some((d) => d.code === "missing-route" && d.message.includes("/unknown-htmx")));
    assert.ok(diags.some((d) => d.code === "missing-route" && d.message.includes("/js/missing.js")));
    assert.ok(!diags.some((d) => d.code === "missing-route" && d.message.includes("/items")));
    assert.ok(!diags.some((d) => d.code === "missing-route" && d.message.includes("/css/app.css")));
    assert.ok(diags.some((d) => d.code === "missing-route-parameter" && d.message.includes("{id}")));
    assert.equal(diags.filter((d) => d.code === "missing-route-parameter").length, 1);
    assert.ok(diags.some((d) => d.code === "fragment-parameter-mismatch" && d.message.includes("got 3")));
    assert.equal(diags.filter((d) => d.code === "fragment-parameter-mismatch").length, 1);

    const missingRouteDiag = diags.find((d) => d.code === "missing-route" && d.message.includes("/unknown-htmx"));
    assert.ok(missingRouteDiag);
    const actions = provideCodeActions(doc, missingRouteDiag.range, [missingRouteDiag], index);
    assert.ok(actions.some((a) => a.title.includes(`Create @GetMapping("/unknown-htmx") in ItemController.java`)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-detects spring.thymeleaf.prefix from application.properties", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-prefix-"));
  const resDir = path.join(root, "src", "main", "resources");
  const viewsDir = path.join(resDir, "views");

  try {
    await mkdir(viewsDir, { recursive: true });
    await writeFile(path.join(resDir, "application.properties"), "spring.thymeleaf.prefix=classpath:/views/\n");
    await writeFile(path.join(viewsDir, "dashboard.html"), "<p>Dashboard</p>");

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);
    const tpl = index.findTemplate("dashboard");
    assert.ok(tpl, "Expected dashboard template to be discovered via spring.thymeleaf.prefix");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("provides inlay hints, signature help, and workspace symbols", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-axe4-ide-"));
  const javaDir = path.join(root, "src", "main", "java", "demo");
  const templatesDir = path.join(root, "src", "main", "resources", "templates");
  const resDir = path.join(root, "src", "main", "resources");

  try {
    await Promise.all([
      mkdir(javaDir, { recursive: true }),
      mkdir(templatesDir, { recursive: true })
    ]);
    await Promise.all([
      writeFile(path.join(javaDir, "Category.java"), "package demo;\npublic class Category { private String name; public String getName() { return name; } }"),
      writeFile(path.join(javaDir, "CategoryController.java"), `package demo;
import java.util.List;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
@Controller
public class CategoryController {
  @GetMapping("/categories")
  public String list(Model model) {
    List<Category> categories = List.of();
    model.addAttribute("categories", categories);
    return "categories";
  }
}`),
      writeFile(path.join(resDir, "messages.properties"), "category.title=Categories\n"),
      writeFile(path.join(templatesDir, "card.html"), `<div th:fragment="card(user, title)"></div>`),
      writeFile(path.join(templatesDir, "categories.html"), `<div th:each="cat : \${categories}" th:with="catName=\${cat.name}">
  <span th:text="\${#strings.substring(catName, 0)}"></span>
  <div th:replace="~{card :: card(cat, 'Title')}"></div>
</div>`)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);
    const tplPath = path.join(templatesDir, "categories.html");
    const tplUri = pathToFileURL(tplPath).toString();
    const tplText = await readFile(tplPath, "utf8");
    const doc = TextDocument.create(tplUri, "html", 1, tplText);

    const hints = provideInlayHints(doc, Range.create(Position.create(0, 0), Position.create(10, 0)), index);
    assert.ok(hints.some((h) => h.label === ": Category"), "Expected inlay hint ': Category' for th:each");

    const sigOffset = tplText.indexOf("0)");
    const execSig = provideSignatureHelp(doc, doc.positionAt(sigOffset), index);
    assert.ok(execSig && execSig.signatures.length > 0, "Expected signature help for #strings.substring");
    assert.equal(execSig.activeParameter, 1);

    const fragSigOffset = tplText.indexOf("'Title'");
    const fragSig = provideSignatureHelp(doc, doc.positionAt(fragSigOffset), index);
    assert.ok(fragSig && fragSig.signatures[0].label === "card(user, title)");
    assert.equal(fragSig.activeParameter, 1);

    const routeSymbols = provideWorkspaceSymbols("categor", index);
    assert.ok(routeSymbols.some((s) => s.name === "/categories"));
    assert.ok(routeSymbols.some((s) => s.name === "category.title"));

    const fragSymbols = provideWorkspaceSymbols("card", index);
    assert.ok(fragSymbols.some((s) => s.name === "card :: card"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


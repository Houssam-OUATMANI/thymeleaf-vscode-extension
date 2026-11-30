import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  DEFAULT_SETTINGS,
  provideCodeActions,
  validateDocument,
  validateJavaDocument
} from "../server/features/diagnosticsProvider";
import { provideCompletions } from "../server/features/completionProvider";
import {
  provideSemanticTokens,
  SEMANTIC_TOKEN_TYPES
} from "../server/features/semanticTokensProvider";
import {
  provideDefinition,
  provideHover,
  provideReferences
} from "../server/features/navigationProvider";
import { provideCodeLenses, provideGutterDecorations } from "../server/features/codeLensProvider";
import { ProjectIndex } from "../server/projectIndex";

import { createFixture } from "./testFixture";

test("completes model properties and reports template/model errors", async () => {
  const fixture = await createFixture();
  try {
    const completionDocument = TextDocument.create(fixture.templateUri, "html", 1, fixture.template);
    const completionOffset = fixture.template.indexOf("displayName") + "display".length;
    const completions = provideCompletions(
      completionDocument,
      completionDocument.positionAt(completionOffset),
      fixture.index
    );
    assert.ok(completions.some(({ label }) => label === "displayName"));

    const brokenTemplate = `<p th:text="\${user.badName}"></p><p th:class="\${user.badClass}"></p><tr th:each="p: \${ps}"><td th:text="\${p.badName}"></td></tr><p th:tex="text"></p><div th:replace="~{missing :: absent}"></div><a th:href="@{/missing}"></a><a th:href="@{/missing.css}"></a><link rel="stylesheet" th:href="@{/css/bundle.css}">`;
    const brokenDocument = TextDocument.create(fixture.templateUri, "html", 2, brokenTemplate);
    const diagnostics = validateDocument(brokenDocument, fixture.index, DEFAULT_SETTINGS);
    assert.ok(diagnostics.some(({ code }) => code === "unknown-attribute"));
    assert.ok(diagnostics.some(({ code, message }) =>
      code === "unknown-model-property" && message.includes("'badClass'")
    ));
    assert.ok(diagnostics.some(({ code }) => code === "missing-template"));
    assert.deepEqual(
      diagnostics.filter(({ code }) => code === "missing-route").map(({ message }) => message),
      [
        "No indexed Spring controller route matches '/missing'.",
        "No indexed Spring controller route matches '/missing.css'."
      ]
    );

    const malformedDocument = TextDocument.create(
      fixture.templateUri,
      "html",
      3,
      `<p th:text="\${user.displayName"></p><p th:tex="value"></p>`
    );
    const malformedDiagnostics = validateDocument(malformedDocument, fixture.index, DEFAULT_SETTINGS);
    const fixes = provideCodeActions(
      malformedDocument,
      malformedDiagnostics[0].range,
      malformedDiagnostics,
      fixture.index
    );
    assert.ok(fixes.some(({ title }) => title === "Insert missing closing brace"));
    assert.ok(fixes.some(({ title }) => title.includes("th:text")));

    const typoDocument = TextDocument.create(
      fixture.templateUri,
      "html",
      4,
      `<span th:text="\${user.displayNme}"></span>`
    );
    const typoDiagnostic = validateDocument(typoDocument, fixture.index, DEFAULT_SETTINGS)
      .find(({ code }) => code === "unknown-model-property");
    assert.ok(typoDiagnostic);
    const typoFixes = provideCodeActions(
      typoDocument,
      typoDiagnostic.range,
      [typoDiagnostic],
      fixture.index
    );
    assert.ok(typoFixes.some(({ title }) => title === "Replace with 'displayName'"));
  } finally {
    await fixture.dispose();
  }
});

test("supports @thymesVar directives for template typing without controllers", async () => {
  const fixture = await createFixture();
  try {
    const templateContent = `<!--/*@thymesVar id="author" type="demo.UserForm"*/-->
<div th:text="\${author.displayName}">Author</div>`;
    const doc = TextDocument.create(fixture.templateUri, "html", 10, templateContent);
    const offset = templateContent.indexOf("displayName") + 2;
    const def = provideDefinition(doc, doc.positionAt(offset), fixture.index);
    assert.ok(def);
    assert.equal(def.uri, pathToFileURL(fixture.modelPath).toString());

    const completions = provideCompletions(
      doc,
      doc.positionAt(templateContent.indexOf("author.") + "author.".length),
      fixture.index
    );
    assert.ok(completions.some(({ label }) => label === "displayName"));

    const badDoc = TextDocument.create(
      fixture.templateUri,
      "html",
      11,
      `<!--/*@thymesVar id="author" type="demo.UserForm"*/--><span th:text="\${author.badField}"></span>`
    );
    const diags = validateDocument(badDoc, fixture.index, DEFAULT_SETTINGS);
    assert.ok(diags.some(({ code }) => code === "unknown-model-property"));
  } finally {
    await fixture.dispose();
  }
});

test("supports generic collection types in @thymesVar directives", async () => {
  const fixture = await createFixture();
  const carPath = path.join(fixture.root, "src", "main", "java", "demo", "Car.java");
  await writeFile(carPath, `package demo;
class Car {
  private String make;
}`);
  await fixture.index.refresh([pathToFileURL(fixture.root).toString()]);

  try {
    for (const genericType of ["java.util.List<demo.Car>", "java.util.List&lt;demo.Car&gt;"]) {
      const template = `<!--/*@thymesVar id="cars" type="${genericType}"*/-->
<span th:text="\${cars.size}"></span>
<span th:each="car : \${cars}" th:text="\${car.make}"></span>`;
      fixture.index.updateOpenTemplate(fixture.templateUri, template);
      const document = TextDocument.create(fixture.templateUri, "html", 1, template);

      assert.equal(
        fixture.index.modelAttributesForTemplate("users/list", fixture.templateUri).get("cars"),
        "java.util.List<demo.Car>"
      );
      assert.deepEqual(
        validateDocument(document, fixture.index, DEFAULT_SETTINGS)
          .filter(({ code }) => code === "unknown-model-property"),
        []
      );
    }
  } finally {
    fixture.index.closeOpenTemplate(fixture.templateUri);
    await fixture.dispose();
  }
});

test("colors and navigates variables and types in regular @thymesVar comments", async () => {
  const fixture = await createFixture();
  const dtoPath = path.join(fixture.root, "src", "main", "java", "demo", "StatusResponseDto.java");
  const template = `<!-- @thymesVar id="status" type="java.util.List<StatusResponseDto>" -->
<span th:text="\${status}"></span>`;

  try {
    await writeFile(dtoPath, `package demo;
class StatusResponseDto {}`);
    await fixture.index.refresh([pathToFileURL(fixture.root).toString()]);
    fixture.index.updateOpenTemplate(fixture.templateUri, template);
    const document = TextDocument.create(fixture.templateUri, "html", 1, template);

    const idOffset = template.indexOf("status");
    const idDefinition = provideDefinition(
      document,
      document.positionAt(idOffset + 2),
      fixture.index
    );
    assert.ok(idDefinition);
    assert.equal(idDefinition.uri, pathToFileURL(dtoPath).toString());

    const typeOffset = template.indexOf("StatusResponseDto") + 4;
    const typeDefinition = provideDefinition(
      document,
      document.positionAt(typeOffset),
      fixture.index
    );
    assert.ok(typeDefinition);
    assert.equal(typeDefinition.uri, pathToFileURL(dtoPath).toString());

    const usageOffset = template.lastIndexOf("status");
    const usageDefinition = provideDefinition(
      document,
      document.positionAt(usageOffset + 2),
      fixture.index
    );
    assert.ok(usageDefinition);
    assert.equal(usageDefinition.uri, fixture.templateUri);
    assert.deepEqual(
      usageDefinition.range.start,
      document.positionAt(idOffset)
    );

    const tokens = provideSemanticTokens(document, fixture.index);
    const decoded: { text: string; type: string }[] = [];
    let line = 0;
    let character = 0;
    for (let index = 0; index < tokens.data.length; index += 5) {
      const deltaLine = tokens.data[index];
      const deltaStart = tokens.data[index + 1];
      line += deltaLine ?? 0;
      character = deltaLine === 0 ? character + (deltaStart ?? 0) : deltaStart ?? 0;
      const offset = document.offsetAt({ line, character });
      const length = tokens.data[index + 2] ?? 0;
      decoded.push({
        text: template.slice(offset, offset + length),
        type: SEMANTIC_TOKEN_TYPES[tokens.data[index + 3] ?? -1] ?? "unknown"
      });
    }
    assert.ok(decoded.some(({ text, type }) => text === "status" && type === "variable"));
    assert.ok(decoded.some(({ text, type }) => text === "StatusResponseDto" && type === "class"));
  } finally {
    fixture.index.closeOpenTemplate(fixture.templateUri);
    await fixture.dispose();
  }
});

test("supports i18n messages.properties resolution, completion, hover, and validation", async () => {
  const fixture = await createFixture();
  try {
    const doc = TextDocument.create(
      fixture.templateUri,
      "html",
      20,
      `<h1 th:text="#{welcome.title}"></h1><span th:text="#{nav."></span>`
    );
    const completionOffset = doc.getText().indexOf("#{nav.") + "#{nav.".length;
    const completions = provideCompletions(doc, doc.positionAt(completionOffset), fixture.index);
    assert.ok(completions.some(({ label }) => label === "nav.home"));

    const defOffset = doc.getText().indexOf("welcome.title") + 2;
    const def = provideDefinition(doc, doc.positionAt(defOffset), fixture.index);
    assert.ok(def);
    assert.equal(def.uri, pathToFileURL(fixture.messagesPath).toString());

    const hover = provideHover(doc, doc.positionAt(defOffset), fixture.index);
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("Welcome to Thymeleaf"));

    const badDoc = TextDocument.create(fixture.templateUri, "html", 21, `<p th:text="#{missing.key}"></p>`);
    const diags = validateDocument(badDoc, fixture.index, DEFAULT_SETTINGS);
    assert.ok(diags.some(({ code }) => code === "missing-message-key"));
  } finally {
    await fixture.dispose();
  }
});

test("supports inlined expressions [[...]] and [(...)] with validation and references", async () => {
  const fixture = await createFixture();
  try {
    const inlineTemplate = `<!--/*@thymesVar id="user" type="demo.UserForm"*/-->
<p>Hello [[ \${user.displayName} ]] and [( \${user.id} )]</p>`;
    const inlinePath = path.join(fixture.root, "src", "main", "resources", "templates", "users", "inlines.html");
    await writeFile(inlinePath, inlineTemplate);
    await fixture.index.refresh([pathToFileURL(fixture.root).toString()]);

    const modelSource = await readFile(fixture.modelPath, "utf8");
    const modelDocument = TextDocument.create(
      pathToFileURL(fixture.modelPath).toString(),
      "java",
      1,
      modelSource
    );
    const propertyOffset = modelSource.indexOf("displayName");
    const references = provideReferences(
      modelDocument,
      modelDocument.positionAt(propertyOffset + 2),
      fixture.index
    );
    assert.ok(references.some(({ uri }) => uri === pathToFileURL(inlinePath).toString()));

    const brokenInline = TextDocument.create(
      fixture.templateUri,
      "html",
      31,
      `<p>Hello [[ \${user.badProperty} ]]</p><p>[( \${user.unclosed </p>`
    );
    const diags = validateDocument(brokenInline, fixture.index, DEFAULT_SETTINGS);
    assert.ok(diags.some(({ code }) => code === "unknown-model-property"));
    assert.ok(diags.some(({ code }) => code === "unclosed-expression"));
  } finally {
    await fixture.dispose();
  }
});

test("colors inline model members and navigates to inline Java methods", async () => {
  const fixture = await createFixture();
  const javaRoot = path.join(fixture.root, "src", "main", "java", "demo");
  const pagePath = path.join(javaRoot, "Page.java");
  const slicePath = path.join(javaRoot, "Slice.java");
  const template = `<!--/*@thymesVar id="page" type="demo.Page"*/-->
<p>[[\${page.title} \${page.hasNext()}]]</p>`;

  try {
    await writeFile(slicePath, `package demo;
public interface Slice {
 public boolean hasNext();
}`);
    await writeFile(pagePath, `package demo;
public class Page implements Slice {
  String title;
 public boolean matches(String value) { return true; }
 public String current() { return title; }
}`);
    await fixture.index.refresh([pathToFileURL(fixture.root).toString()]);

    const document = TextDocument.create(fixture.templateUri, "html", 1, template);
    const methodOffset = template.indexOf("hasNext");
    const definition = provideDefinition(
      document,
      document.positionAt(methodOffset + 2),
      fixture.index
    );
    assert.ok(definition);
    assert.equal(definition.uri, pathToFileURL(slicePath).toString());
    assert.ok(fixture.index.findMethodDefinition("demo.Page", "matches"));

    const nestedTemplate = `<!--/*@thymesVar id="page" type="demo.Page"*/-->
<p>[[\${page.matches(page.current())}]]</p>`;
    const nestedDocument = TextDocument.create(fixture.templateUri, "html", 1, nestedTemplate);
    const nestedMethodOffset = nestedTemplate.indexOf("matches");
    const nestedDefinition = provideDefinition(
      nestedDocument,
      nestedDocument.positionAt(nestedMethodOffset + 2),
      fixture.index
    );
    assert.ok(nestedDefinition);
    assert.equal(nestedDefinition.uri, pathToFileURL(pagePath).toString());

    const tokens = provideSemanticTokens(document, fixture.index);
    const decoded: { text: string; type: string }[] = [];
    let line = 0;
    let character = 0;
    for (let index = 0; index < tokens.data.length; index += 5) {
      const deltaLine = tokens.data[index];
      const deltaStart = tokens.data[index + 1];
      line += deltaLine ?? 0;
      character = deltaLine === 0 ? character + (deltaStart ?? 0) : deltaStart ?? 0;
      const offset = document.offsetAt({ line, character });
      const length = tokens.data[index + 2] ?? 0;
      decoded.push({
        text: template.slice(offset, offset + length),
        type: SEMANTIC_TOKEN_TYPES[tokens.data[index + 3] ?? -1] ?? "unknown"
      });
    }

    assert.ok(decoded.some(({ text, type }) => text === "title" && type === "property"));
    assert.ok(decoded.some(({ text, type }) => text === "hasNext" && type === "method"));
  } finally {
    await fixture.dispose();
  }
});

test("supports inherited properties from Java superclasses", async () => {
  const fixture = await createFixture();
  try {
    const doc = TextDocument.create(
      fixture.templateUri,
      "html",
      40,
      `<!--/*@thymesVar id="admin" type="demo.AdminForm"*/-->
<span th:text="\${admin.displayName}"></span>`
    );
    const offset = doc.getText().indexOf("displayName") + 2;
    const def = provideDefinition(doc, doc.positionAt(offset), fixture.index);
    assert.ok(def);
    assert.equal(def.uri, pathToFileURL(fixture.modelPath).toString());

    const completions = provideCompletions(
      doc,
      doc.positionAt(doc.getText().indexOf("admin.") + "admin.".length),
      fixture.index
    );
    assert.ok(completions.some(({ label }) => label === "role"));
    assert.ok(completions.some(({ label }) => label === "displayName"));
  } finally {
    await fixture.dispose();
  }
});

test("completes properties for model values returned by a repository call", async () => {
  const fixture = await createFixture();
  try {
    const text = `<tr th:each="post: \${repoPosts}"><td th:text="\${post.}"></td></tr>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const offset = text.indexOf("post.") + "post.".length;
    const completions = provideCompletions(
      document,
      document.positionAt(offset),
      fixture.index
    );

    assert.ok(completions.some(({ label }) => label === "id"));
    assert.ok(completions.some(({ label }) => label === "title"));
  } finally {
    await fixture.dispose();
  }
});

test("completes selection-expression properties from th:object context", async () => {
  const fixture = await createFixture();
  try {
    const text = `<form th:object="\${user}"><input th:field="*{dis}"></form>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const offset = text.indexOf("*{dis") + "*{dis".length;
    const completions = provideCompletions(
      document,
      document.positionAt(offset),
      fixture.index
    );

    assert.ok(completions.some(({ label }) => label === "displayName"));
  } finally {
    await fixture.dispose();
  }
});

test("supports th:with local variables in completion and diagnostics", async () => {
  const fixture = await createFixture();
  try {
    const text = `<div th:with="localUser=\${user}, count=42">
  <span th:text="\${localUser.dis}"></span>
</div>
<span th:text="\${local}"></span>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const insideOffset = text.indexOf("localUser.dis") + "localUser.dis".length;
    const insideCompletions = provideCompletions(
      document,
      document.positionAt(insideOffset),
      fixture.index
    );
    assert.ok(insideCompletions.some(({ label }) => label === "displayName"));

    const outsideOffset = text.indexOf("\${local}") + "\${local".length;
    const outsideCompletions = provideCompletions(
      document,
      document.positionAt(outsideOffset),
      fixture.index
    );
    assert.ok(!outsideCompletions.some(({ label }) => label === "localUser"));
  } finally {
    await fixture.dispose();
  }
});

test("restricts th:object scope strictly to its enclosing element without leaking", async () => {
  const fixture = await createFixture();
  try {
    const text = `<form th:object="\${user}">
  <input th:field="*{dis}">
</form>
<div th:text="*{dis}"></div>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const insideOffset = text.indexOf("*{dis") + "*{dis".length;
    const insideCompletions = provideCompletions(
      document,
      document.positionAt(insideOffset),
      fixture.index
    );
    assert.ok(insideCompletions.some(({ label }) => label === "displayName"));

    const outsideOffset = text.lastIndexOf("*{dis") + "*{dis".length;
    const outsideCompletions = provideCompletions(
      document,
      document.positionAt(outsideOffset),
      fixture.index
    );
    assert.ok(!outsideCompletions.some(({ label }) => label === "displayName"));
  } finally {
    await fixture.dispose();
  }
});

test("supports void HTML5 elements like input without corrupting th:each scope", async () => {
  const fixture = await createFixture();
  try {
    const text = `<div th:each="p : \${ps}">
  <input type="text" name="filter">
  <span th:text="\${p.tit}"></span>
</div>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const offset = text.indexOf("p.tit") + "p.tit".length;
    const completions = provideCompletions(
      document,
      document.positionAt(offset),
      fixture.index
    );
    assert.ok(completions.some(({ label }) => label === "title"));
  } finally {
    await fixture.dispose();
  }
});

test("provides quick fixes for missing message keys and unknown properties", async () => {
  const fixture = await createFixture();
  try {
    const text = `<p th:text="#{missing.test.key}"></p>
<p th:text="\${user.unknownProp}"></p>`;
    const document = TextDocument.create(fixture.templateUri, "html", 1, text);
    const diagnostics = validateDocument(document, fixture.index, DEFAULT_SETTINGS);

    const messageDiag = diagnostics.find((d) => d.code === "missing-message-key");
    assert.ok(messageDiag);
    const messageActions = provideCodeActions(
      document,
      messageDiag.range,
      [messageDiag],
      fixture.index
    );
    assert.ok(messageActions.some((a) => a.title.includes("missing.test.key")));

    const propDiag = diagnostics.find((d) => d.code === "unknown-model-property");
    assert.ok(propDiag);
    const propActions = provideCodeActions(
      document,
      propDiag.range,
      [propDiag],
      fixture.index
    );
    assert.ok(propActions.some((a) => a.title.includes("@thymesVar")));
  } finally {
    await fixture.dispose();
  }
});

test("provides bidirectional CodeLens and Gutter decorations between controllers and templates", async () => {
  const fixture = await createFixture();
  try {
    const javaDoc = TextDocument.create(
      pathToFileURL(fixture.controllerPath).toString(),
      "java",
      1,
      fixture.controller
    );
    const javaLenses = provideCodeLenses(javaDoc, fixture.index);
    assert.ok(javaLenses.length > 0);
    assert.ok(javaLenses.some((l) => l.command?.title.includes("users/list.html")));

    const javaGutter = provideGutterDecorations(
      pathToFileURL(fixture.controllerPath).toString(),
      "java",
      fixture.index
    );
    assert.ok(javaGutter.some((g) => g.tooltip.includes("users/list.html")));

    const htmlDoc = TextDocument.create(
      pathToFileURL(path.join(fixture.root, "src/main/resources/templates/users/list.html")).toString(),
      "html",
      1,
      `<div>Hello</div>`
    );
    const htmlLenses = provideCodeLenses(htmlDoc, fixture.index);
    assert.ok(htmlLenses.some((l) => l.command?.title.includes("UserController")));

    const htmlGutter = provideGutterDecorations(htmlDoc.uri, "html", fixture.index);
    assert.ok(htmlGutter.some((g) => g.tooltip.includes("UserController")));
  } finally {
    await fixture.dispose();
  }
});

test("compacts long template paths and controller names in CodeLens titles", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-compact-codelens-"));
  const templateRoot = path.join(root, "src", "main", "resources", "templates");
  const javaRoot = path.join(root, "src", "main", "java", "com", "example", "admin");
  const templateName = "admin/customer/management/long-template-name";
  const templatePath = path.join(templateRoot, ...templateName.split("/")) + ".html";
  const controllerPath = path.join(javaRoot, "CustomerManagementController.java");
  const controllerText = `package com.example.admin;
@Controller class CustomerManagementController {
  @GetMapping("/")
  String page() { return "${templateName}"; }
}`;

  try {
    await Promise.all([
      mkdir(path.dirname(templatePath), { recursive: true }),
      mkdir(javaRoot, { recursive: true })
    ]);
    await Promise.all([
      writeFile(templatePath, `<html></html>`),
      writeFile(controllerPath, controllerText)
    ]);
    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);
    const javaDocument = TextDocument.create(
      pathToFileURL(controllerPath).toString(),
      "java",
      1,
      controllerText
    );
    const templateDocument = TextDocument.create(
      pathToFileURL(templatePath).toString(),
      "html",
      1,
      `<html></html>`
    );

    const templateLens = provideCodeLenses(javaDocument, index)[0];
    assert.ok(templateLens?.command?.title.includes("long-template-name.html"));
    assert.ok(templateLens?.command?.title.includes("…/"));
    assert.ok(!templateLens?.command?.title.includes(templateName));

    const controllerLens = provideCodeLenses(templateDocument, index)[0];
    assert.ok(controllerLens?.command?.title.includes("CustomerManagementController.page()"));
    assert.ok(!controllerLens?.command?.title.includes("com.example.admin"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("suggests classic HTML attributes alongside Thymeleaf attributes in HTML tags", async () => {
  const fixture = await createFixture();
  try {
    // 1. In <div >: suggests both Thymeleaf attributes and global HTML attributes
    const divDoc = TextDocument.create(fixture.templateUri, "html", 1, "<div >");
    const divCompletions = provideCompletions(divDoc, divDoc.positionAt(5), fixture.index);
    assert.ok(divCompletions.some(({ label }) => label === "th:text"));
    assert.ok(divCompletions.some(({ label }) => label === "th:if"));
    assert.ok(divCompletions.some(({ label }) => label === "class"));
    assert.ok(divCompletions.some(({ label }) => label === "id"));
    assert.ok(divCompletions.some(({ label }) => label === "style"));

    // 2. In <form >: suggests form-specific attributes like action, method, enctype
    const formDoc = TextDocument.create(fixture.templateUri, "html", 1, "<form >");
    const formCompletions = provideCompletions(formDoc, formDoc.positionAt(6), fixture.index);
    assert.ok(formCompletions.some(({ label }) => label === "action"));
    assert.ok(formCompletions.some(({ label }) => label === "method"));
    assert.ok(formCompletions.some(({ label }) => label === "th:action"));
    assert.ok(formCompletions.some(({ label }) => label === "th:object"));

    // 3. Typing prefix "cl" suggests class, th:class, th:classappend
    const clDoc = TextDocument.create(fixture.templateUri, "html", 1, "<div cl>");
    const clCompletions = provideCompletions(clDoc, clDoc.positionAt(7), fixture.index);
    assert.ok(clCompletions.some(({ label }) => label === "class"));
    assert.ok(clCompletions.some(({ label }) => label === "th:class"));
    assert.ok(clCompletions.some(({ label }) => label === "th:classappend"));

    // 4. Typing prefix "ac" in form suggests action and th:action
    const acDoc = TextDocument.create(fixture.templateUri, "html", 1, "<form ac>");
    const acCompletions = provideCompletions(acDoc, acDoc.positionAt(8), fixture.index);
    assert.ok(acCompletions.some(({ label }) => label === "action"));
    assert.ok(acCompletions.some(({ label }) => label === "th:action"));

    // 5. Typing prefix "ty" in input suggests type
    const inputDoc = TextDocument.create(fixture.templateUri, "html", 1, "<input ty>");
    const inputCompletions = provideCompletions(inputDoc, inputDoc.positionAt(9), fixture.index);
    assert.ok(inputCompletions.some(({ label }) => label === "type"));
  } finally {
    await fixture.dispose();
  }
});

test("offers CodeLens, gutter decorations, diagnostics and Quick Fix to create missing template from controller action", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-create-template-"));
  const javaDir = path.join(root, "src", "main", "java", "demo");
  const controllerPath = path.join(javaDir, "AdminController.java");
  const controller = `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class AdminController {
  @GetMapping("/admin/users")
  public String listUsers() {
    return "admin/users/index";
  }

  @GetMapping("/home")
  public String home() {
    return "/index";
  }
}
`;

  try {
    await mkdir(javaDir, { recursive: true });
    await writeFile(controllerPath, controller);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const javaDoc = TextDocument.create(
      pathToFileURL(controllerPath).toString(),
      "java",
      1,
      controller
    );

    // 1. CodeLens offers to create both missing templates
    const lenses = provideCodeLenses(javaDoc, index);
    const adminLens = lenses.find((l) => l.command?.title === "$(new-file) Create template 'admin/users/index.html'");
    assert.ok(adminLens);
    assert.equal(adminLens.command!.command, "thymeleaf.createTemplate");
    assert.deepEqual(adminLens.command!.arguments, ["admin/users/index", javaDoc.uri]);

    const homeLens = lenses.find((l) => l.command?.title === "$(new-file) Create template 'index.html'");
    assert.ok(homeLens);
    assert.equal(homeLens.command!.command, "thymeleaf.createTemplate");
    assert.deepEqual(homeLens.command!.arguments, ["index", javaDoc.uri]);

    // 2. Gutter decorations indicate missing templates
    const gutter = provideGutterDecorations(javaDoc.uri, "java", index);
    assert.ok(gutter.some((g) => g.tooltip.includes("admin/users/index.html")));
    assert.ok(gutter.some((g) => g.tooltip.includes("index.html")));

    // 3. Diagnostics detect missing controller views
    const diagnostics = validateJavaDocument(javaDoc, index);
    assert.equal(diagnostics.length, 2);
    assert.ok(diagnostics.some((d) => d.code === "missing-controller-view" && d.message.includes("admin/users/index.html")));
    assert.ok(diagnostics.some((d) => d.code === "missing-controller-view" && d.message.includes("index.html")));

    // 4. Quick Fix code actions offer to create the template
    const adminDiag = diagnostics.find((d) => d.message.includes("admin/users/index.html"))!;
    const actions = provideCodeActions(javaDoc, adminDiag.range, [adminDiag], index);
    const createAction = actions.find((a) => a.title.includes("admin/users/index.html"));
    assert.ok(createAction);
    assert.equal(createAction.command?.command, "thymeleaf.createTemplate");
    assert.deepEqual(createAction.command?.arguments, ["admin/users/index", javaDoc.uri]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("displays Javadoc on hover for model properties in Thymeleaf templates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-javadoc-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const modelPath = path.join(java, "Customer.java");
  const templatePath = path.join(templates, "customer.html");

  const model = `package demo;
class Customer {
  /**
   * The unique identifier of the customer.
   */
  private Long id;

  /**
   * Full customer legal name.
   *
   * @return the customer name
   */
  public String getName() {
    return "John";
  }
}
`;
  const controller = `package demo;
@Controller class CustomerController {
  @GetMapping("/customer")
  String view(Model model) {
    model.addAttribute("customer", new Customer());
    return "customer";
  }
}
`;
  const template = `<div>
  <span th:text="\${customer.id}"></span>
  <span th:text="\${customer.name}"></span>
</div>`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(modelPath, model),
      writeFile(path.join(java, "CustomerController.java"), controller),
      writeFile(templatePath, template)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);
    const document = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, template);

    // 1. Hover on property 'id'
    const idOffset = template.indexOf("customer.id") + "customer.".length;
    const idHover = provideHover(document, document.positionAt(idOffset), index);
    assert.ok(idHover, "Expected hover on customer.id");
    assert.match(idHover.contents.value, /\*\*id\*\*: `Long`/);
    assert.match(idHover.contents.value, /The unique identifier of the customer\./);

    // 2. Hover on getter property 'name'
    const nameOffset = template.indexOf("customer.name") + "customer.".length;
    const nameHover = provideHover(document, document.positionAt(nameOffset), index);
    assert.ok(nameHover, "Expected hover on customer.name");
    assert.match(nameHover.contents.value, /\*\*name\*\*: `String`/);
    assert.match(nameHover.contents.value, /Full customer legal name\./);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("offers Extract Fragment refactoring code action on HTML selection", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-extract-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "index.html");

  const templateContent = `<!DOCTYPE html>
<html>
<body>
  <header class="navbar">
    <h1>Site Title</h1>
  </header>
</body>
</html>`;

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, templateContent);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const startOffset = templateContent.indexOf('<header class="navbar">');
    const endOffset = templateContent.indexOf('</header>') + '</header>'.length;
    const range = {
      start: doc.positionAt(startOffset),
      end: doc.positionAt(endOffset)
    };

    const actions = provideCodeActions(doc, range, [], index);
    const extractAction = actions.find((a) => a.title === "Thymeleaf: Extract Fragment");
    assert.ok(extractAction, "Expected 'Thymeleaf: Extract Fragment' code action");
    assert.equal(extractAction.kind, "refactor.extract");

    // WorkspaceEdit replaces the selection with th:replace and inserts th:fragment before </body>
    const changes = extractAction.edit?.changes?.[doc.uri];
    assert.ok(changes && changes.length === 2, "Expected two edits: replacement and fragment declaration");

    const replaceEdit = changes.find((c) => c.newText.includes('th:replace="~{::extractedFragment}"'));
    assert.ok(replaceEdit, "Expected replacement edit with th:replace");
    assert.match(replaceEdit.newText, /<header\b/, "Should preserve original root tag instead of forcing a div");

    const fragmentEdit = changes.find((c) => c.newText.includes('th:fragment="extractedFragment"'));
    assert.ok(fragmentEdit, "Expected fragment declaration edit with th:fragment");
    assert.match(fragmentEdit.newText, /<header class="navbar">/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("indexes static assets and prevents false positive missing-route warnings on links", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-static-assets-"));
  const staticDir = path.join(root, "src", "main", "resources", "static", "css");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const cssFile = path.join(staticDir, "style.css");
  const templatePath = path.join(templates, "index.html");

  const templateContent = `<!DOCTYPE html>
<html>
<body>
  <a th:href="@{/css/style.css}">CSS Link</a>
  <a th:href="@{'/user/' + \${userId}}">Dynamic Link</a>
  <a th:href="@{/nonexistent/missing}">Missing Route Link</a>
</body>
</html>`;

  try {
    await Promise.all([
      mkdir(staticDir, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(cssFile, "body { color: red; }"),
      writeFile(templatePath, templateContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    assert.ok(index.findStaticFile("/css/style.css"), "Static file should be indexed");
    assert.equal(index.findStaticFile("css/style.css")?.path, "/css/style.css");

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // /css/style.css exists -> no diagnostic
    // '/user/' + ${userId} is dynamic -> no diagnostic
    // /nonexistent/missing -> reported as missing-route
    const missingRoutes = diagnostics.filter((d) => d.code === "missing-route");
    assert.equal(missingRoutes.length, 1);
    assert.match(missingRoutes[0].message, /missing/);

    // Definition jumps to static file
    const linkOffset = templateContent.indexOf("/css/style.css");
    const definition = provideDefinition(doc, doc.positionAt(linkOffset + 2), index);
    assert.ok(definition);
    assert.equal(definition.uri, pathToFileURL(cssFile).toString());

    // Hover indicates static asset
    const hover = provideHover(doc, doc.positionAt(linkOffset + 2), index);
    assert.ok(hover);
    assert.match(hover.contents.value, /Static asset/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports safe-navigation ?. and indexed bracket access in SpEL expressions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-spel-operators-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const userFile = path.join(java, "User.java");
  const controllerFile = path.join(java, "UserController.java");
  const templatePath = path.join(templates, "users.html");

  const userJava = `package demo;
public class User {
  public Address address;
  public String name;
}
class Address {
  public String city;
}
`;
  const controllerJava = `package demo;
import java.util.List;
@Controller
public class UserController {
  @GetMapping("/users")
  public String getUsers(Model model) {
    model.addAttribute("users", List.of(new User()));
    model.addAttribute("user", new User());
    return "users";
  }
}
`;
  const templateContent = `<div th:text="\${user?.address?.city}"></div>
<div th:text="\${users[0].name}"></div>
<div th:text="\${users[0]?.address?.city}"></div>
<div th:text="\${user?.invalidProperty}"></div>
`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(userFile, userJava),
      writeFile(controllerFile, controllerJava),
      writeFile(templatePath, templateContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // Only user?.invalidProperty should be reported
    const unknownProps = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.equal(unknownProps.length, 1);
    assert.match(unknownProps[0].message, /invalidProperty/);

    // Navigation on city in user?.address?.city
    const cityOffset = templateContent.indexOf("city");
    const definition = provideDefinition(doc, doc.positionAt(cityOffset + 1), index);
    assert.ok(definition, "Should navigate to Address.city through safe navigation");
    assert.equal(definition.uri, pathToFileURL(userFile).toString());

    // Navigation on name in users[0].name
    const nameOffset = templateContent.indexOf("name");
    const nameDef = provideDefinition(doc, doc.positionAt(nameOffset + 1), index);
    assert.ok(nameDef, "Should navigate to User.name through bracket indexing");
    assert.equal(nameDef.uri, pathToFileURL(userFile).toString());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports Map dynamic keys and Object types without unknown-model-property errors", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-maps-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const controllerFile = path.join(java, "MapController.java");
  const templatePath = path.join(templates, "map.html");

  const controllerJava = `package demo;
import java.util.Map;
public class Article {
  public String title;
}
@Controller
public class MapController {
  @GetMapping("/map")
  public String getMap(Model model) {
    model.addAttribute("articles", (Map<String, Article>) null);
    model.addAttribute("genericMap", (Map) null);
    model.addAttribute("rawObj", new Object());
    return "map";
  }
}
`;
  const templateContent = `<div th:text="\${articles.firstArticle.title}"></div>
<div th:text="\${articles['secondArticle'].title}"></div>
<div th:text="\${genericMap.arbitraryKey}"></div>
<div th:text="\${rawObj.anyProperty}"></div>
<div th:text="\${articles.firstArticle.unknownProperty}"></div>
`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(controllerFile, controllerJava),
      writeFile(templatePath, templateContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // Only unknownProperty on Article should be reported
    const unknownProps = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.equal(unknownProps.length, 1);
    assert.match(unknownProps[0].message, /unknownProperty/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("indexes Spring @ControllerAdvice global model attributes across templates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-advice-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const adviceFile = path.join(java, "GlobalAdvice.java");
  const templatePath = path.join(templates, "page.html");

  const adviceJava = `package demo;
import org.springframework.web.bind.annotation.ControllerAdvice;
import org.springframework.web.bind.annotation.ModelAttribute;

public class CurrentUser {
  public String username;
  public String email;
}

@ControllerAdvice
public class GlobalAdvice {
  @ModelAttribute("currentUser")
  public CurrentUser getCurrentUser() {
    return new CurrentUser();
  }
}
`;
  const templateContent = `<p th:text="\${currentUser.username}"></p>
<p th:text="\${currentUser.invalidField}"></p>
`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(adviceFile, adviceJava),
      writeFile(templatePath, templateContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // currentUser.username is valid; currentUser.invalidField is reported
    const unknownProps = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.equal(unknownProps.length, 1);
    assert.match(unknownProps[0].message, /invalidField/);

    // Navigation on username
    const usernameOffset = templateContent.indexOf("username");
    const definition = provideDefinition(doc, doc.positionAt(usernameOffset + 1), index);
    assert.ok(definition, "Should navigate to CurrentUser.username");
    assert.equal(definition.uri, pathToFileURL(adviceFile).toString());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("indexes multiple returned views in controller handlers for navigation and code lenses", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-multi-views-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const controllerFile = path.join(java, "MultiViewController.java");
  const successTemplate = path.join(templates, "success.html");

  const controllerJava = `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class MultiViewController {
  @GetMapping("/flow")
  public String flow(boolean ok) {
    if (ok) {
      return "success";
    }
    return "error";
  }
}
`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(controllerFile, controllerJava),
      writeFile(successTemplate, "<h1>Success</h1>")
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    // Check that handlers match both returned views
    const successHandlers = index.getHandlersForTemplate("success");
    const errorHandlers = index.getHandlersForTemplate("error");
    assert.equal(successHandlers.length, 1);
    assert.equal(errorHandlers.length, 1);
    assert.equal(successHandlers[0].name, "flow");
    assert.equal(errorHandlers[0].name, "flow");

    // Check CodeLenses generated for the controller
    const javaDoc = TextDocument.create(pathToFileURL(controllerFile).toString(), "java", 1, controllerJava);
    const lenses = provideCodeLenses(javaDoc, index);
    assert.ok(lenses.some((l) => l.command?.title.includes("success.html")), "Expected CodeLens for success.html");
    assert.ok(lenses.some((l) => l.command?.title.includes("error.html")), "Expected CodeLens for missing error.html");

    // validateJavaDocument should report error.html as missing, but not success.html
    const javaDiagnostics = validateJavaDocument(javaDoc, index);
    assert.equal(javaDiagnostics.length, 1);
    assert.match(javaDiagnostics[0].message, /error\.html/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports Spring Beans @Service and @Component in SpEL expressions with navigation, hover and completion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-spring-beans-"));
  const java = path.join(root, "src", "main", "java", "demo");
  const templates = path.join(root, "src", "main", "resources", "templates");
  const serviceFile = path.join(java, "SecurityService.java");
  const templatePath = path.join(templates, "secure.html");

  const serviceJava = `package demo;
import org.springframework.stereotype.Service;

@Service("authz")
public class SecurityService {
  public boolean hasPermission(String role) {
    return true;
  }
}
`;
  const templateContent = `<div th:if="\${@authz.hasPermission('ADMIN')}">Admin Only</div>
<div th:if="\${@authz.invalidMethod()}">Broken</div>
`;

  try {
    await Promise.all([
      mkdir(java, { recursive: true }),
      mkdir(templates, { recursive: true })
    ]);
    await Promise.all([
      writeFile(serviceFile, serviceJava),
      writeFile(templatePath, templateContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    assert.ok(index.findSpringBean("authz"), "Spring bean @authz should be indexed");

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // @authz.hasPermission is valid; @authz.invalidMethod is reported
    const unknownProps = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.equal(unknownProps.length, 1);
    assert.match(unknownProps[0].message, /invalidMethod/);

    // Navigation on @authz jumps to SecurityService
    const authzOffset = templateContent.indexOf("@authz");
    const beanDef = provideDefinition(doc, doc.positionAt(authzOffset + 2), index);
    assert.ok(beanDef, "Should navigate to Spring Bean @authz");
    assert.equal(beanDef.uri, pathToFileURL(serviceFile).toString());

    // Navigation on hasPermission jumps to method definition
    const methodOffset = templateContent.indexOf("hasPermission");
    const methodDef = provideDefinition(doc, doc.positionAt(methodOffset + 2), index);
    assert.ok(methodDef, "Should navigate to SecurityService.hasPermission");
    assert.equal(methodDef.uri, pathToFileURL(serviceFile).toString());

    // Hover on @authz shows Spring bean details
    const beanHover = provideHover(doc, doc.positionAt(authzOffset + 2), index);
    assert.ok(beanHover, "Hover on @authz should return bean info");
    assert.match(beanHover.contents.value, /Spring Bean/);

    // Completion on ${@ offers @authz
    const completions = provideCompletions(doc, doc.positionAt(authzOffset + 1), index);
    assert.ok(completions.some((c: any) => c.label === "@authz"), "Completion should suggest @authz");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates extended execution objects #arrays, #bools, #authentication, #strings without false positives", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-exec-objs-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "exec.html");

  const templateContent = `<p th:if="\${#arrays.length({'a', 'b'}) > 0}">Array</p>
<p th:if="\${#bools.isTrue(true)}">Bool</p>
<p th:text="\${#authentication.getName()}">User</p>
<p th:text="\${#strings.substringAfter('hello-world', '-')}">World</p>
<p th:text="\${#arrays.invalidMethod()}">Broken</p>
`;

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, templateContent);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);
    const diagnostics = validateDocument(doc, index, DEFAULT_SETTINGS);

    // Only #arrays.invalidMethod should be flagged
    const unknownProps = diagnostics.filter((d) => d.code === "unknown-model-property");
    assert.equal(unknownProps.length, 1);
    assert.match(unknownProps[0].message, /invalidMethod/);

    // Hover on #arrays shows its description
    const arraysOffset = templateContent.indexOf("#arrays");
    const hover = provideHover(doc, doc.positionAt(arraysOffset + 1), index);
    assert.ok(hover, "Hover on #arrays should return doc");
    assert.match(hover.contents.value, /array objects/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supports Thymeleaf Layout Dialect layout:decorate and layout:fragment with navigation and references", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-layout-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const layoutPath = path.join(templates, "layouts", "base.html");
  const pagePath = path.join(templates, "home.html");

  const layoutContent = `<!DOCTYPE html>
<html>
<body>
  <div layout:fragment="content">Base Content</div>
</body>
</html>`;

  const pageContent = `<!DOCTYPE html>
<html layout:decorate="layouts/base">
<body>
  <div layout:fragment="content">Home Custom Content</div>
  <div layout:decorate="missing/layout"></div>
</body>
</html>`;

  try {
    await mkdir(path.join(templates, "layouts"), { recursive: true });
    await Promise.all([
      writeFile(layoutPath, layoutContent),
      writeFile(pagePath, pageContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const pageDoc = TextDocument.create(pathToFileURL(pagePath).toString(), "html", 1, pageContent);
    const diagnostics = validateDocument(pageDoc, index, DEFAULT_SETTINGS);

    // Missing layout should be reported
    const missingTemplates = diagnostics.filter((d) => d.code === "missing-template");
    assert.equal(missingTemplates.length, 1);
    assert.match(missingTemplates[0].message, /missing\/layout/);

    // Navigation on layout:decorate="layouts/base" jumps to base.html
    const layoutRefOffset = pageContent.indexOf("layouts/base");
    const definition = provideDefinition(pageDoc, pageDoc.positionAt(layoutRefOffset + 2), index);
    assert.ok(definition, "Should navigate to layouts/base.html");
    assert.equal(definition.uri, pathToFileURL(layoutPath).toString());

    // Fragment content is indexed on base.html
    const baseTemplate = index.findTemplate("layouts/base");
    assert.ok(baseTemplate, "base template should be indexed");
    assert.ok(baseTemplate.fragments.some((f) => f.name === "content"), "Fragment 'content' should be indexed");

    // References on 'content' in home.html finds definition in base.html
    const fragOffset = pageContent.indexOf("content");
    const refs = provideReferences(pageDoc, pageDoc.positionAt(fragOffset + 1), index);
    assert.ok(refs.length >= 1, "Should find references for fragment 'content'");
    assert.ok(refs.some((r) => r.uri === pathToFileURL(layoutPath).toString()), "References should include base.html");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates undefined variables and provides quick fixes", async () => {
  const fixture = await createFixture();
  try {
    const invalidTemplate = `<div th:text="\${nonExistentVar}"></div>
<span th:text="\${usr.displayName}"></span>
<p th:text="\${user.displayName}"></p>
<div th:with="localA = 123"><span th:text="\${localA}"></span></div>
<div th:fragment="card(title, icon)"><span th:text="\${title}"></span></div>
<span th:text="\${param.query}"></span>
<span th:text="\${#strings.toUpperCase(user.displayName)}"></span>`;

    const doc = TextDocument.create(fixture.templateUri, "html", 1, invalidTemplate);
    const diagnostics = validateDocument(doc, fixture.index, DEFAULT_SETTINGS);

    const undefinedVarDiags = diagnostics.filter((d) => d.code === "undefined-variable");
    assert.equal(undefinedVarDiags.length, 2, "Should report exactly 2 undefined variables: nonExistentVar and usr");
    assert.ok(undefinedVarDiags.some((d) => d.message.includes("'nonExistentVar'")));
    assert.ok(undefinedVarDiags.some((d) => d.message.includes("'usr'")));

    // Quick fixes for 'usr' (which is close to 'user')
    const usrDiag = undefinedVarDiags.find((d) => d.message.includes("'usr'"))!;
    const actions = provideCodeActions(doc, usrDiag.range, [usrDiag], fixture.index);
    assert.ok(actions.some((a) => a.title === "Replace with 'user'"), "Should suggest replacement with 'user'");
    assert.ok(actions.some((a) => a.title.includes("@thymesVar id=\"usr\"")), "Should offer adding @thymesVar");

    // Setting undefinedVariables=false disables these warnings
    const disabledDiags = validateDocument(doc, fixture.index, {
      ...DEFAULT_SETTINGS,
      validation: { ...DEFAULT_SETTINGS.validation, undefinedVariables: false }
    });
    assert.equal(disabledDiags.filter((d) => d.code === "undefined-variable").length, 0);

    // String literals like CSS classes must never be reported as undefined variables
    const ternaryTemplate = `<a th:class="\${user != null ? 'btn btn-outline btn-info btn-active' : 'btn btn-outline btn-info'}"></a>`;
    const ternaryDoc = TextDocument.create(fixture.templateUri, "html", 2, ternaryTemplate);
    const ternaryDiags = validateDocument(ternaryDoc, fixture.index, DEFAULT_SETTINGS);
    assert.deepEqual(ternaryDiags.filter((d) => d.code === "undefined-variable"), []);

    // Nested expressions inside link expressions @{...} must be validated for undefined variables
    const linkTemplate = `<a th:href="@{/(page=\${user != null ? 1 : 0}, term=\${pss.term})}"></a>`;
    const linkDoc = TextDocument.create(fixture.templateUri, "html", 3, linkTemplate);
    const linkDiags = validateDocument(linkDoc, fixture.index, DEFAULT_SETTINGS);
    const pssDiag = linkDiags.find((d) => d.code === "undefined-variable" && d.message.includes("'pss'"));
    assert.ok(pssDiag, "Should report undefined-variable for 'pss' inside link parameters");
    const linkText = linkDoc.getText();
    const startOffset = linkDoc.offsetAt(pssDiag.range.start);
    const endOffset = linkDoc.offsetAt(pssDiag.range.end);
    assert.equal(linkText.slice(startOffset, endOffset), "pss");
  } finally {
    await fixture.dispose();
  }
});

test("navigates to local variable declarations, selection methods, and Java ModelAndView", async () => {
  const fixture = await createFixture();
  try {
    const templateWithLocal = `<div th:each="item : \${ps}">
  <span th:text="\${item.title}"></span>
</div>
<div th:with="discount = 0.2">
  <span th:text="\${discount}"></span>
</div>
<div th:object="\${ps}">
  <span th:text="*{isFirst()}"></span>
</div>`;

    const doc = TextDocument.create(fixture.templateUri, "html", 1, templateWithLocal);

    // 1. F12 on 'item' inside ${item.title} navigates to th:each="item : ${ps}"
    const itemOffset = templateWithLocal.indexOf("item.title");
    const itemDef = provideDefinition(doc, doc.positionAt(itemOffset), fixture.index);
    assert.ok(itemDef, "Definition for item should be found");
    assert.equal(itemDef.uri, fixture.templateUri, "Should navigate within the same HTML template");
    const eachItemOffset = templateWithLocal.indexOf("item : ");
    assert.deepEqual(itemDef.range.start, doc.positionAt(eachItemOffset));

    // 2. F12 on 'discount' inside ${discount} navigates to th:with="discount = 0.2"
    const discountUsage = templateWithLocal.lastIndexOf("discount");
    const discountDef = provideDefinition(doc, doc.positionAt(discountUsage), fixture.index);
    assert.ok(discountDef, "Definition for discount should be found");
    assert.equal(discountDef.uri, fixture.templateUri);
    const withOffset = templateWithLocal.indexOf("discount =");
    assert.deepEqual(discountDef.range.start, doc.positionAt(withOffset));

    // 3. F12 on 'isFirst' inside *{isFirst()} navigates to Java method
    const isFirstOffset = templateWithLocal.indexOf("isFirst");
    const isFirstDef = provideDefinition(doc, doc.positionAt(isFirstOffset), fixture.index);
    assert.ok(isFirstDef, "Definition for isFirst() should be found on selected object");

    // 4. Navigation from Java ModelAndView to template
    const javaDoc = TextDocument.create(
      pathToFileURL(fixture.controllerPath).toString(),
      "java",
      1,
      `package demo;
class MyCtrl {
  ModelAndView test() {
    return new ModelAndView("users/list");
  }
}`
    );
    const viewOffset = javaDoc.getText().indexOf("users/list");
    const viewDef = provideDefinition(javaDoc, javaDoc.positionAt(viewOffset + 2), fixture.index);
    assert.ok(viewDef, "Should navigate from ModelAndView to template");
    assert.equal(viewDef.uri, fixture.templateUri);
  } finally {
    await fixture.dispose();
  }
});

test("links controller returning fragment (view :: fragment) to template, CodeLens, and Go to Definition", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-fragment-return-"));
  const templates = path.join(root, "src", "main", "resources", "templates", "items");
  const java = path.join(root, "src", "main", "java", "demo");
  const templatePath = path.join(templates, "index.html");
  const controllerPath = path.join(java, "ItemController.java");

  const templateContent = `<!DOCTYPE html>
<html>
<body>
  <div th:fragment="itemRow">
    <span th:text="\${itemTitle}">Sample</span>
  </div>
</body>
</html>`;

  const controllerContent = `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
class ItemController {
  @GetMapping("/item/row")
  String getItemRow(Model model) {
    model.addAttribute("itemTitle", "Book");
    return "items/index :: itemRow";
  }
}`;

  try {
    await Promise.all([
      mkdir(templates, { recursive: true }),
      mkdir(java, { recursive: true })
    ]);
    await Promise.all([
      writeFile(templatePath, templateContent),
      writeFile(controllerPath, controllerContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    // 1. Controller handlers should match template items/index
    const handlers = index.getHandlersForTemplate("items/index");
    assert.equal(handlers.length, 1, "Handler returning fragment should match template");
    assert.equal(handlers[0].name, "getItemRow");

    // 2. Model attributes from fragment handler should be available to template
    const modelAttrs = index.modelAttributesForTemplate("items/index");
    assert.ok(modelAttrs.get("itemTitle")?.includes("String"), "modelAttribute 'itemTitle' should be resolved");

    // 3. CodeLens in Java controller should offer Jump/Open fragment
    const javaDoc = TextDocument.create(pathToFileURL(controllerPath).toString(), "java", 1, controllerContent);
    const lenses = provideCodeLenses(javaDoc, index);
    assert.ok(lenses.length > 0, "CodeLens should be present on controller handler");
    const fragLens = lenses.find((l) => l.command?.title.includes("fragment 'itemRow'"));
    assert.ok(fragLens, "CodeLens title should reference fragment 'itemRow'");
    assert.equal(fragLens?.command?.command, "thymeleaf.openFragment");

    // 4. Go to Definition on return "items/index :: itemRow" should jump directly to the fragment
    const offset = controllerContent.indexOf("items/index :: itemRow") + 2;
    const def = provideDefinition(javaDoc, javaDoc.positionAt(offset), index);
    assert.ok(def, "Go to Definition should resolve");
    assert.equal(def?.uri, pathToFileURL(templatePath).toString());
    assert.equal(def?.range.start.line, 3, "Should jump to the line of th:fragment='itemRow'");

    // 5. Gutter decoration should mention fragment
    const gutter = provideGutterDecorations(pathToFileURL(controllerPath).toString(), "java", index);
    assert.ok(gutter.some((g) => g.tooltip.includes("fragment: itemRow in items/index.html")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("provides hover documentation on Thymeleaf and dialect attributes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-hover-attr-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "hover.html");

  const templateContent = `<div th:each="item : \${items}">
  <span th:text="\${item}"></span>
  <p sec:authorize="hasRole('ADMIN')">Admin</p>
</div>`;

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, templateContent);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const doc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, templateContent);

    // 1. Hover on th:each
    const eachOffset = templateContent.indexOf("th:each") + 2;
    const eachHover = provideHover(doc, doc.positionAt(eachOffset), index);
    assert.ok(eachHover, "Hover on th:each should be returned");
    assert.ok(eachHover?.contents.value.includes("Iterate over a collection"), "Description of th:each should be in hover");

    // 2. Hover on th:text
    const textOffset = templateContent.indexOf("th:text") + 2;
    const textHover = provideHover(doc, doc.positionAt(textOffset), index);
    assert.ok(textHover, "Hover on th:text should be returned");
    assert.ok(textHover?.contents.value.includes("Set escaped element text"), "Description of th:text should be in hover");

    // 3. Hover on sec:authorize
    const secOffset = templateContent.indexOf("sec:authorize") + 2;
    const secHover = provideHover(doc, doc.positionAt(secOffset), index);
    assert.ok(secHover, "Hover on sec:authorize should be returned");
    assert.ok(secHover?.contents.value.includes("Spring Security authorization expression"), "sec:authorize hover should be returned");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completes Spring Security dialect attributes and their values", async () => {
  const fixture = await createFixture();
  try {
    for (const [text, expected] of [
      ["<div sec:auth", "sec:authorize"],
      ["<div data-sec-auth", "data-sec-authorize"]
    ] as const) {
      const doc = TextDocument.create(fixture.templateUri, "html", 1, text);
      const completions = provideCompletions(doc, doc.positionAt(text.length), fixture.index);
      assert.ok(completions.some(({ label }) => label === expected));
      if (text.startsWith("<div sec:")) {
        for (const name of [
          "sec:authorize",
          "sec:authorize-expr",
          "sec:authorize-url",
          "sec:authorize-acl",
          "sec:authentication"
        ]) {
          assert.ok(completions.some(({ label }) => label === name), `Expected ${name} completion`);
        }
      }
    }

    const authorizeText = `<div sec:authorize="hasRole('ADMIN')"></div>`;
    const authorizeDoc = TextDocument.create(fixture.templateUri, "html", 1, authorizeText);
    const authorizeOffset = authorizeText.indexOf("ADMIN") + "ADMIN".length;
    const authorizeCompletions = provideCompletions(
      authorizeDoc,
      authorizeDoc.positionAt(authorizeOffset),
      fixture.index
    );
    assert.ok(authorizeCompletions.some(({ label }) => label === "hasRole()"));
    assert.ok(authorizeCompletions.some(({ label }) => label === "hasPermission()"));

    const authenticationText = `<span data-sec-authentication="pri"></span>`;
    const authenticationDoc = TextDocument.create(fixture.templateUri, "html", 1, authenticationText);
    const authenticationOffset = authenticationText.indexOf("pri") + "pri".length;
    const authenticationCompletions = provideCompletions(
      authenticationDoc,
      authenticationDoc.positionAt(authenticationOffset),
      fixture.index
    );
    assert.ok(authenticationCompletions.some(({ label }) => label === "principal.username"));

    const urlText = `<div sec:authorize-url=""></div>`;
    const urlDoc = TextDocument.create(fixture.templateUri, "html", 1, urlText);
    const urlOffset = urlText.indexOf('=""') + 2;
    const urlCompletions = provideCompletions(urlDoc, urlDoc.positionAt(urlOffset), fixture.index);
    assert.ok(urlCompletions.some(({ label }) => label === "GET /admin"));

    const aclText = `<div sec:authorize-acl=""></div>`;
    const aclDoc = TextDocument.create(fixture.templateUri, "html", 1, aclText);
    const aclOffset = aclText.indexOf('=""') + 2;
    const aclCompletions = provideCompletions(aclDoc, aclDoc.positionAt(aclOffset), fixture.index);
    assert.ok(aclCompletions.some(({ label }) => label === "${object} :: 'READ'"));
  } finally {
    await fixture.dispose();
  }
});

test("supports literal substitutions |...| with validation and quick fixes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-literal-sub-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const templatePath = path.join(templates, "sub.html");

  // Valid literal substitution and an unclosed literal substitution
  const validContent = `<span th:text="|Hello \${name}!|"></span>`;
  const invalidContent = `<span th:text="|Hello \${name}"></span>`;

  try {
    await mkdir(templates, { recursive: true });
    await writeFile(templatePath, validContent);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    // 1. Valid literal substitution should have no unclosed diagnostics
    const validDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, validContent);
    const validDiags = validateDocument(validDoc, index, DEFAULT_SETTINGS);
    const unclosedPipesValid = validDiags.filter((d) => d.code === "unclosed-literal-substitution");
    assert.equal(unclosedPipesValid.length, 0, "No unclosed pipe diagnostic expected for valid syntax");

    // 2. Unclosed literal substitution should report error
    const invalidDoc = TextDocument.create(pathToFileURL(templatePath).toString(), "html", 1, invalidContent);
    const invalidDiags = validateDocument(invalidDoc, index, DEFAULT_SETTINGS);
    const unclosedPipesInvalid = invalidDiags.filter((d) => d.code === "unclosed-literal-substitution");
    assert.equal(unclosedPipesInvalid.length, 1, "Expected 1 unclosed-literal-substitution diagnostic");
    assert.ok(unclosedPipesInvalid[0].message.includes("missing a closing '|'"));

    // 3. Quick Fix should propose inserting missing '|'
    const actions = provideCodeActions(invalidDoc, unclosedPipesInvalid[0].range, unclosedPipesInvalid, index);
    const insertPipeFix = actions.find((a) => a.title.includes("Insert missing closing '|'"));
    assert.ok(insertPipeFix, "Quick fix to insert missing '|' should be offered");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses incremental caching across index refreshes for faster processing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "thymeleaf-cache-test-"));
  const templates = path.join(root, "src", "main", "resources", "templates");
  const java = path.join(root, "src", "main", "java", "demo");
  const templatePath = path.join(templates, "index.html");
  const javaPath = path.join(java, "HomeController.java");

  const templateContent = `<div th:text="\${title}">Home</div>`;
  const javaContent = `package demo;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
class HomeController {
  @GetMapping("/")
  String home(Model model) {
    model.addAttribute("title", "My Home");
    return "index";
  }
}`;

  try {
    await Promise.all([
      mkdir(templates, { recursive: true }),
      mkdir(java, { recursive: true })
    ]);
    await Promise.all([
      writeFile(templatePath, templateContent),
      writeFile(javaPath, javaContent)
    ]);

    const index = new ProjectIndex();
    await index.refresh([pathToFileURL(root).toString()]);

    const initialHandlers = index.controllerHandlers;
    assert.equal(initialHandlers.length, 1);

    // Second refresh with unchanged files: caches should be utilized seamlessly
    await index.refresh([pathToFileURL(root).toString()]);
    assert.equal(index.controllerHandlers.length, 1);
    assert.equal(index.templates.length, 1);
    assert.equal(index.findTemplate("index")?.name, "index");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


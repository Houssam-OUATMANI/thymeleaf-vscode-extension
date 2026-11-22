# Changelog

All notable changes to this project are documented in this file.

## [2.0.0] - 2026-11-22

### Added

- **First-class HTMX Integration:**
  - Full recognition of HTMX attributes (`hx-get`, `hx-post`, `hx-put`, `hx-delete`, `hx-patch`, `hx-target`, `hx-swap`, `hx-trigger`, `hx-push-url`, etc.) and `data-hx-*` equivalents without false-positive attribute warnings.
  - TextMate syntax highlighting for `hx-*` and `data-hx-*` attributes in HTML templates.
  - Rich autocompletion for HTMX attributes and attribute values (e.g. `hx-swap` modes such as `innerHTML`, `outerHTML`, `beforebegin`, etc., and `hx-target` CSS selectors).
  - Clean Spring route completion inside `hx-get|hx-post|...` proposing raw route paths without unwanted `@{...}` wrapping and without duplicate slashes.
  - Official hover documentation on all HTMX attributes displaying description and syntax.
- **SpEL `T(...)` Static Type and Enum Resolution:**
  - Java enum indexing: constants (e.g. `Status.ACTIVE`), standard enum methods (`name()`, `ordinal()`, `values()`), and custom methods.
  - Resolve `${T(com.example.Status).ACTIVE}` and chained method invocations in SpEL expressions without false diagnostics.
  - Autocompletion for Java classes inside `${T(...)}` and enum constants/methods after `${T(Class).}`.
  - Go to Definition and Hover on class names inside `T(...)` and on static/enum members.
- **Quick Fix: "Add property to Java class":**
  - When `unknown-model-property` is reported on a workspace Java class, offer a Quick Fix LSP action to declare the field and its getters/setters (or just the field when using Lombok `@Data` or `@Getter`).
- **Fragment Extraction Parameter Auto-detection:**
  - Automatically detect variables used in the selected HTML snippet when running "Extract Fragment", generating parameterized fragments `th:fragment="name(user, title)"` and parameterized call sites `th:replace="~{::name(user=${user}, title=${title})}"`.
- **Configurable Extension Settings:**
  - `thymeleaf.codeLens.enabled`: Toggle CodeLens annotations above controllers and templates.
  - `thymeleaf.gutterIcons.enabled`: Toggle editor margin gutter icons with live re-rendering on configuration change.
  - `thymeleaf.validation.missingRoutes`: Configure validation severity (`warning`, `error`, `ignore`) for unresolved Spring controller routes in `@{...}` links.
- **Performance & Cache Optimization:**
  - File-level `mtimeMs` caching in `ProjectIndex` preventing redundant disk reads.
  - Parallel directory traversal (`Promise.all`) speeding up multi-level workspace indexing.
  - Cross-platform `clean` build script for artifact purging before bundling.
- Complete indexed Spring routes and the official `redirect:` and `forward:` navigation prefixes in Java controller view strings.

### Improved

- Fragment parameter definitions with default values and whitespace (e.g. `th:fragment="frag ( a , b = 'default' )"`) are now correctly parsed and scoped.
- Support JavaBeans property syntax on SpEL execution objects (e.g. `#authentication.name`, `#fields.errors('field')`).
- Add `missing-selection-target` diagnostic when orphan selection expressions `*{...}` are used without an enclosing `th:object`.
- Use Java Language Server inferred types for local variables declared with `var`, preserving concrete generic arguments in Thymeleaf model diagnostics and completions.
- Highlight the complete Java controller view name when navigating to its Thymeleaf template.

## [1.1.0] - 2026-11-03

### Added

- Recognize model attributes added through `Model.addAttribute` and `ModelAndView.addObject`, including attributes used in nested URL expressions such as `@{/categories/{id}/update(id=${categoryId})}`.
- Complete model attribute names in nested Thymeleaf expressions and navigate to their controller declarations.
- Complete Spring route URLs without duplicating slashes and insert snippets for dynamic route segments.

### Improved

- Infer Java model types from method calls and resolve fields initialized with factory methods such as `Instant.now()`.
- Preserve model expression completion while typing an incomplete nested expression inside a link URL.

## [1.0.0] - 2026-11-01

### Added

- Add document highlighting for local Thymeleaf variables declared by `th:each`, `th:with`, and fragment parameters, including their uses in Thymeleaf expressions.
- Support navigation and hover on members in composite SpEL expressions, including negation, boolean expressions, ternaries, and nested parentheses.
- Return precise origin ranges for Go to Definition so Ctrl+Click highlights the complete referenced route, template, fragment, or expression target.

### Improved

- Refine controller and template CodeLens titles with short controller names and compact template paths.
- Show a QuickPick when a template is linked to multiple Spring controller handlers instead of opening an arbitrary controller.
- Validate and document Thymeleaf, Layout Dialect, and Spring Security syntax highlighting and snippets.

## [0.9.0] - 2026-10-27

### Added

- Support Spring controller view returns targeting fragments (e.g. `return "users :: userRow"` or `return "admin/dashboard :: stats"`) for HTMX and partial rendering:
  - Correctly matches controller handlers and links model attributes to the parent template.
  - Generates specialized CodeLens `Open fragment '<fragment>' in '<template>.html'` and gutter markers with direct jump via `thymeleaf.openFragment`.
  - Enables "Go to Definition" (F12) from Java view return strings directly to the target fragment in HTML.
- Add official documentation on Hover for all Thymeleaf attributes (`th:text`, `th:each`, `th:if`, `th:field`, `th:replace`, `data-th-*`, etc.) displaying syntax and descriptions.
- Add hover documentation for Layout Dialect (`layout:decorate`, `layout:fragment`) attributes.
- Complete Spring Security dialect support with completion and hover documentation for `sec:authorize`, `sec:authorize-expr`, `sec:authorize-url`, `sec:authorize-acl`, and `sec:authentication`; add SpEL and attribute-value suggestions, `data-sec-*` support, and syntax highlighting.
- Support Thymeleaf literal substitutions (`|...|`):
  - Add TextMate syntax highlighting for `|...|` string substitution blocks while preserving nested SpEL expression coloring.
  - Add diagnostic validation for unclosed literal substitutions (`unclosed-literal-substitution`) with Quick Fix to insert the missing closing pipe `|`.
- Improve Extract Fragment refactoring:
  - Automatically detect and preserve the original root HTML tag (e.g. `<header>`, `<tr>`, `<li>`) instead of forcing a generic `<div>`, defaulting to clean `<th:block>` when appropriate.
  - Add interactive destination selection: extract into the current template (at bottom) or extract into a separate external template file (e.g. `fragments/common`), automatically creating the file and parent folders if needed.

### Improved

- Implement incremental file-level caching across index refreshes for Java sources, HTML templates, and `.properties` message bundles, reducing CPU usage by more than 90% in large Spring Boot workspaces.
- Enable esbuild minification and tree shaking for production builds (`vscode:prepublish`), reducing client and server bundle sizes by more than 50% and improving extension startup time.

## [0.8.0] - 2026-10-26

### Added

- Report undefined variables in Thymeleaf expressions (`undefined-variable` diagnostics) when variables are not declared in Spring controllers, `@ControllerAdvice`, `@thymesVar` directives, local loop/with scopes, Spring Beans, or built-in execution objects.
- Add Quick Fixes for undefined variables: typo suggestions (`Did you mean '...'?`) using Levenshtein distance and quick action to add `<!--/*@thymesVar*/-->` directive.
- Add configuration `thymeleaf.validation.undefinedVariables` (defaults to `true`).
- Recognize parameterized fragment variables (`th:fragment="name(arg1, arg2)"` and `layout:fragment`) in enclosing local scope.
- Recognize additional Thymeleaf execution objects (`#fields`, `#messages`, `#uris`, `#temporals`, `#locale`, `#ctx`, `#request`, `#response`, `#session`) and implicit servlet objects (`param`, `session`, `application`).
- Complete "Go to Definition" (F12) for local loop variables (`th:each`), local scoped variables (`th:with`), and parameterized fragment arguments (`th:fragment`), jumping straight to their declaration in the HTML template.
- Support Go to Definition for root methods on selected objects (`*{isFirst()}`) in selection expressions.
- Support Go to Definition from Spring controller `new ModelAndView("viewName")` and `setViewName("viewName")` to Thymeleaf templates.
- Support bidirectional Go to Definition on `layout:fragment` between child templates and layout parent definitions.

### Fixed

- Prevent false-positive `undefined-variable` diagnostics on CSS class names and text in string literals (e.g., `'btn btn-outline'` inside ternary expressions).
- Extract and validate `${...}` expressions nested inside `@{...}` link expressions — variables in URL parameters like `@{/(page=${page}, term=${pss.term})}` are now checked for undefined-variable diagnostics, enabling detection of typos such as `pss` instead of `ps`.

## [0.7.0] - 2026-10-21

### Added

- Support `@ControllerAdvice` global model attributes — attributes added via `@ModelAttribute` in advice classes are now available across all templates for completion, hover, navigation, and validation.
- Support multiple returned views in controller handlers — handlers that return multiple view names (via arrays, conditionals, or `viewTargets`) now generate code lenses and gutter decorations for each resolved view, with diagnostics and quick fixes per target.
- Support Spring Beans (`@Service`, `@Component`, `@Repository`) in SpEL expressions — `@beanName.property` references complete, navigate to their Java declaration, display hover documentation, and report unknown properties.
- Expand built-in Thymeleaf execution objects — `#arrays`, `#bools`, `#objects`, `#authentication`, `#authorization`, `#vars`, `#root`, and others are now recognized and exempt from unknown-property diagnostics.
- Support Thymeleaf Layout Dialect — `layout:decorate` template references are validated and navigable; `layout:fragment` definitions are indexed and available for cross-template fragment navigation and references.

## [0.6.0] - 2026-10-19

### Added


- Add syntax highlighting and Java navigation for model variables and Java types declared in `@thymesVar` HTML comments.
- Add syntax highlighting for Thymeleaf inline expressions and Java-backed properties and methods.
- Support navigation to Java methods with nested arguments, including inherited methods.

### Improved

- Resolve generic `@thymesVar` collection types and expose their element properties and methods in completions.
- Sort completion suggestions alphabetically and preselect the first suggestion, using native VS Code item kinds for variables, properties, and methods.

## [0.5.0] - 2026-10-09

### Added

- Complete standard HTML attributes with global and element-specific suggestions in HTML templates.
- Report unknown Thymeleaf attributes and suggest likely corrections.
- Validate model properties in Thymeleaf expressions against indexed Java model types.

### Improved

- Improve Java indexing and model-type inference for Thymeleaf completion and validation, including `var` values initialized with literals, collection factories, and resolvable static factory methods.
- Complete Java-backed model properties for inferred JDK types such as `String`, `Instant`, and `LocalDateTime`.

## [0.4.0] - 2026-10-07

### Added

- Add code lenses to navigate between Spring controller handlers, Thymeleaf templates, and referenced fragments.
- Add gutter markers for controller mappings, templates, and Thymeleaf fragments.
- Add quick fixes to declare unresolved model properties with a `thymesVar` directive or create a missing message key in a message bundle.

### Improved

- Detect unresolved properties in nested model expressions and recognize additional `sec:*` and `layout:*` attributes.
- Improve Thymeleaf expression parsing and completion.

### Notes

- README screenshots are linked from the repository and are not included in the extension package.

## [0.3.1] - 2026-10-06

### Added

- Add README screenshots showing completion, Java-backed model support, and quick fixes.

### Notes

- Screenshots are linked from the repository and are not included in the VSIX package.

## [0.3.0] - 2026-10-06

### Added

- Support HTML5 `data-th-*` attribute aliases for Thymeleaf completion, navigation, diagnostics, and syntax highlighting.

### Notes

- Java source indexing refreshes when files are saved. With VS Code Auto Save enabled, Java changes are indexed automatically as they are saved.

## [0.2.0] - 2026-10-04

### Added

- Go to Type Definition from Thymeleaf model properties and model variables.
- Go to Definition, hover information, and completion for uniquely resolved no-argument Java and JDK methods, including inherited dependency-interface members exposed by JDTLS.
- Contextual completion for `*{...}` selection expressions using the enclosing `th:object`.
- Trigger Thymeleaf attribute completion after whitespace and replace partial attribute prefixes precisely.
- Infer model collection types from `List.of`, `Set.of`, `Collection.of`, and `Arrays.asList` controller expressions.
- Resolve overloaded generic repository methods by argument count and preserve class type parameters across Spring Data inheritance.
- Keep completion and navigation responsive while editing templates by updating their in-memory index without rebuilding the whole workspace on every change.

### Fixed

- The language server no longer crashes during startup when registering workspace-folder change handling.
- Nested model-property navigation and hover now resolve the exact member under the cursor.
- Multi-root indexing retains all templates and refuses ambiguous template/type names instead of selecting an arbitrary root.
- Message bundles now parse Java `.properties` whitespace separators, escapes, Unicode escapes, continued lines, and last-definition-wins duplicate keys.
- Workspace-folder changes refresh the index; index refreshes are serialized to avoid overlapping rebuilds.
- Same-named views in separate workspace roots retain separate Spring model inference and Java navigation.
- Open template edits update fragments and Thymeleaf variable directives immediately; closing a template restores its indexed disk content.

## [0.1.0] - 2026-10-03

### Added

- Thymeleaf-aware completion, syntax highlighting, snippets, hover information, and semantic coloring in HTML templates.
- Java and Thymeleaf navigation for model attributes and properties, Spring routes, view names, templates, and fragments.
- Diagnostics for malformed expressions, unknown attributes, unresolved model properties, missing routes, templates, fragments, and message keys.
- Quick fixes for unclosed expressions and common Thymeleaf attribute and model-property misspellings.
- Java model indexing for common Spring MVC controllers, `Model.addAttribute`, `@ModelAttribute`, Java fields, getters, records, and common generic collection types.
- JDTLS integration for Java project classpath and external type symbol resolution.
- Coordinated rename edits for supported Java model properties and their Thymeleaf references.
- Configurable template locations and validation settings.

### Notes

- Java model and Spring handler association uses source analysis and does not cover all runtime behavior or the full SpEL language.
- Compiler-backed type enrichment requires the `redhat.java` language server in standard mode.

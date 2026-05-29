# Simple YAML Tools

A small VS Code extension that provides YAML validation, JSON Schema-backed diagnostics and hovers, and sorting commands.

## Features

- YAML syntax validation for `.yaml` and `.yml` files.
- JSON Schema validation using `simpleYaml.schemas` or compatible `yaml.schemas` settings.
- Clear diagnostics for common schema failures:
  - missing required nodes (`Node is not found`)
  - invalid key node types
  - invalid value types
  - disallowed child nodes
- Hover descriptions from `description` or `markdownDescription` fields in the matching schema.
- Commands:
  - `YAML: Sort Keys`
  - `YAML: Sort Lists`
  - `YAML: Sort Keys and Lists`

## Schema configuration

```json
{
  "simpleYaml.schemas": {
    "./schemas/clientnote.schema.json": "notes/*.yaml"
  }
}
```

Schema keys may be workspace-relative paths, absolute paths, `file://` URIs, or HTTP(S) URLs. Values may be one glob or an array of globs.

## Demo

Compile first:

```fish
npm install
npm run compile
```

Then launch an Extension Development Host with only this extension enabled:

```fish
code --disable-extensions --extensionDevelopmentPath=(pwd) fixtures/demo-workspace
```

Open files in `fixtures/demo-workspace/notes` to try validation, hovers, and sorting.

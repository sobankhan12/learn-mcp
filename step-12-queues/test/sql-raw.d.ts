// Vite (which bundles the tests) imports a file's text with the ?raw suffix.
declare module "*.sql?raw" {
  const text: string;
  export default text;
}

// Vite also reads many files at once at build time: import.meta.glob. Only
// the form test/query-org-filter.test.ts uses is declared here.
interface ImportMeta {
  glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, unknown>;
}

// Markdown files (*.md?raw) are declared in src/skills/markdown.d.ts (step 10).

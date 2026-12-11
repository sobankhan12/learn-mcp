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

// Step 8: the sample policies, read as text by test/embeddings.test.ts.
declare module "*.md?raw" {
  const text: string;
  export default text;
}

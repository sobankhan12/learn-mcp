// Vite bundles a Markdown file's text into the Worker when it is imported
// with the ?raw suffix. A deployed Worker has no file system to read it from.
declare module "*.md?raw" {
  const text: string;
  export default text;
}

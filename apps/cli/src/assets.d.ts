/** Files Vite inlines as strings (`?raw`), e.g. the skill guide. */
declare module "*.md?raw" {
  const content: string;
  export default content;
}

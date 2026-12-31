// The help pages, imported as text (next.config.ts, `turbopack.rules`).
declare module "*.md" {
  const text: string;
  export default text;
}

// vitest/vite resolves `?raw` imports to the file text.
declare module "*?raw" {
  const text: string;
  export default text;
}

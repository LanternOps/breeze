// Vite's `?raw` import: a file's text. Tests use it to pin wiring from source.
declare module '*?raw' {
  const text: string;
  export default text;
}

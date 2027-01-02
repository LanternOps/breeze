declare module 'virtual:breeze-named-scripts' {
  /** Put in at the end of the build. A page holds the places of its scripts in `scripts`. */
  const list: { scripts: string[]; routes: Record<string, number[]> };
  export default list;
}

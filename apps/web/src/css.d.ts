// Stylesheets are imported for their side effect (Vite bundles them); there is nothing to type.
declare module "*.css";
// `?raw` gives the text of the file. The /design page reads the tokens this way, to show their values.
declare module "*.css?raw" {
  const text: string;
  export default text;
}

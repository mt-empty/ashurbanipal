// Seed SQL, which build-demo.mjs bundles as text.
declare module "*.sql" {
  const text: string;
  export default text;
}

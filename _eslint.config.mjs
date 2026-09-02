export default [{
  languageOptions: {
    ecmaVersion: 2023,
    sourceType: "module",
    globals: { console: "readonly", process: "readonly", Buffer: "readonly", setTimeout: "readonly", Intl: "readonly", URL: "readonly", __dirname: "readonly" },
  },
  rules: { "no-undef": "error", "no-unused-vars": "warn" },
}];

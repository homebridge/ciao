import type { Config } from "jest";

const config: Config = {
  transform: { "^.+\\.ts$": ["ts-jest", { tsconfig: "tsconfig.build.json" }] },
  testEnvironment: "node",
  // The compiler writes each relative import of the source with the .js name its output file carries. Jest reads the source rather than that output, so the
  // name is looked up without its extension and finds the .ts file.
  moduleNameMapper: { "^(\\.{1,2}/.*)\\.js$": "$1" },
  coverageReporters: ["lcov"],
  collectCoverageFrom: [
    "src/**",
  ],
};

export default config;

import { createLocators } from "./locator.js";

Object.defineProperty(globalThis, "__damntest", { value: createLocators(document) });

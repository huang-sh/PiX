import { DOMWrapper } from "@vue/test-utils";

// A dialog teleports its content to <body>, outside the mounted wrapper, so
// queries that may reach one go through the document instead.
export const dom = (selector: string) => new DOMWrapper<Element>(document.querySelector(selector)!);
export const inDocument = (selector: string) => document.querySelector(selector) !== null;

/// <reference types="vite/client" />
declare module 'htmldiff-js' {
    export default class HtmlDiff {
        static execute(oldHtml: string, newHtml: string): string;
    }
}

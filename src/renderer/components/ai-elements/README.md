# PiX chat patterns

PiX composes [shadcn-vue AI Elements](https://www.shadcn-vue.com/docs/ai-elements) from the official Reka Nova registry sources in [components/ui](../ui). The registry provides source files. The upstream MIT license is in [ui/LICENSE](../ui/LICENSE).

- [Chat](https://www.shadcn-vue.com/docs/ai-elements/chat) uses Message Scroller. Each panel controls its own scroll position while loading history, following live output or switching branches. Keep the viewport and content refs attached to their respective elements.
- [Message](https://www.shadcn-vue.com/docs/ai-elements/message) uses Message, Bubble and Message Footer. PiX renders assistant Markdown with its existing file and browser link handling.
- [Reasoning](https://www.shadcn-vue.com/docs/ai-elements/reasoning) and [Tool](https://www.shadcn-vue.com/docs/ai-elements/tool) use Trace. Code Block displays tool output as plain text. The optional Shiki highlighter is omitted.
- [Prompt Input](https://www.shadcn-vue.com/docs/ai-elements/prompt-input) uses Input Group and Attachment in PromptComposer. PiX owns IME, paste, queued messages and model selection.

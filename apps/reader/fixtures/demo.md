# Reader fixture

This document exercises the parts of Writer's editor that a terminal can't
draw on its own: **tables**, a _Mermaid_ diagram, `inline code`, math, and a
local image loaded relative to this file. Links work too: [the other
fixture](./second.md), [a heading here](#math), and [an external
site](https://example.com).

## Table

| Feature | Rendered by          | Status |
| ------- | -------------------- | -----: |
| Tables  | `tableDecorations`   |      ✓ |
| Mermaid | `mermaidDecorations` |      ✓ |
| Math    | KaTeX                |      ✓ |
| Images  | local file server    |      ✓ |

## Mermaid

```mermaid
flowchart LR
  CLI[reader-computer] -->|CDP pipe| Chrome[Headless Chrome]
  Chrome -->|PNG frames| CLI
  CLI -->|kitty graphics| Terminal
  Terminal -->|keys + mouse| CLI
```

## Math

Inline math like $e^{i\pi} + 1 = 0$ sits in a sentence, and display math
gets its own block:

$$
\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}
$$

## Image

![A generated sunrise](./images/sunrise.png)

## Lists and quotes

- First item with a [link](https://writer.computer)
- Second item
  - Nested item
- [ ] A task
- [x] A finished task

> A blockquote, styled with the app's blockquote border.

```ts
function greet(name: string): string {
  return `Hello, ${name}`;
}
```

Some closing paragraphs so there is something to scroll through.

Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor
incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis
nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.

Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu
fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in
culpa qui officia deserunt mollit anim id est laborum.

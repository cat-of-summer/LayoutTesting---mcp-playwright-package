# Symptom → tool

A quick-choice table: what you came with and what to look at it with.

## The design

| Symptom | What to look with |
|---|---|
| I do not know which frames to build | `figma_structure` with `depth: 1` and `figma_export` with `kind: "render"` |
| The editor answers timeout while `editor.state` is ready | `figma_status` with `figma`: `file.editor.state` is the state for this file, `view_only` - the file is shared for viewing only |
| The file is view-only | the stand makes a copy in drafts itself on the first `figma_*` (a form for the human or `FIGMA_DUPLICATE_TEAM`); a refusal or a client without forms - a question to the human: edit access or `figma_sync` with `duplicate: "<team>"`; otherwise the ui channel: `figma_inspect` and `figma_export` with `channel: "ui"` |
| "The monthly limit of the View/Collab seat is spent", `rest.tier1.remaining: 0` | REST is silent until next month: the editor for the file, a copy in drafts or the ui channel; `FIGMA_SEAT=full` if the seat is actually Full |
| `copy.stale` in the answers | the designer edited the original after copying: `figma_sync` with `duplicate` again |
| Editor: "the file is still loading" | a heavy file opens longer than `FIGMA_EDITOR_OPEN_MS`: repeat the call, it keeps waiting for the same load; check with `figma_status` with `figma` and `deep: true` (time to the Plugin API, renderer, screenshot on failure) |
| `staleSnapshot` in the answer | both channels refused, the node came from an older snapshot: mind `ageHours`, a fresh one comes when the editor or REST opens |
| A property `figma_inspect` does not show | `figma_script`: built-in props, layout, typography, variables, styles, components, rest or your own script, read-only |
| Nothing to compare with: no node snapshot | `figma_compare` with `image` - a PNG exported from Figma, `mode: "pixel"` only |
| More than a hundred frames in the file | `figma_sync` without a node-id, with `page` and `offset` |
| I do not know where the node from the task sits or who its parent is | `path` in the `figma_inspect` and `figma_sync` answers |
| The frame has no header, footer, modal — but a gap for them | search the file: `figma_sync` without a node-id, `figma_components`; ask the human afterwards |
| A tall mobile frame is unreadable in parts | `figma_export` with `parts: "children"` — one part per child frame |
| An element sticks out past its parent, the render shows it whole | `clipped` in the `figma_export` answer; `[clip]` on the parent in the outline — trust the design |
| I am starting on a block and do not know where to begin | `figma_spec` — tree, paint, texts and assets in one call |
| Not sure the block is taken apart to the end | `unresolved` in the `figma_spec` answer: collapsed nodes, svg without a color, links not synced |
| Three identical cards, something is aligned "by itself" | `parallels` in `figma_components` — fixed heights across instances |
| I do not know a node's color, stroke, radius, opacity | `figma_inspect` with `mode: "outline"` — paint sits in the curly braces |
| The text is cut with an ellipsis | `figma_inspect` with `mode: "text"`, or the `text` section of `figma_spec` |
| I do not know what an element does | `figma_behavior`, `figma_comments` |
| I do not know what a variant switches into | `figma_sync` from `next` of `blocking` in `figma_behavior` |
| I do not know what to export from here | the `assets` section of `figma_spec`: `plan` holds ready export lists |
| I need an icon | `figma_export` with `kind: "svg"` on the node id |
| The icons on the page are black | `monochrome: true` in the export answer — set the wrapper `color` from the `color` field |
| I need a photo | `figma_export` with `kind: "original"` (the source) or `"placed"` (the frame of the design) |
| A shape with an image fill, a crop, a rotation | `figma_export` with `kind: "render"` |
| The export refused: "no visible layers" | a hidden layer — repeat with hidden layers shown |
| A heavy PNG | `image_convert` to WebP |

## Comparison

| Symptom | What to look with |
|---|---|
| Do the texts and type sizes match | `figma_compare` with `mode: "semantic"` |
| Do the backgrounds, borders, lines and radii match | the `paint` section of the same report |
| Does the picture match, not just the texts | `figma_compare` with `sections: true` — pixel per section |
| What has not been compared for this frame yet | `coverage` in the `figma_compare` answer |
| A node is "not found" in `paint` | check which bucket: `shifted` — it moved, and by how much is shown; `notFound` — it was nowhere |
| Every x is off by half a scrollbar | `scrollbarNote` in the `figma_compare` answer; `browser_open` with `scrollbars: "overlay"` |
| Desktop and mobile frames with different contacts | `figma_breakpoints` → `contentMismatch` |
| `interaction_audit` says unsettled everywhere | background animation: `ignore` with its selector; canvas and video are ignored anyway |

## The markup

| Symptom | What to look with |
|---|---|
| My edit did not apply | `computed_styles` → `matched_rules` → restart the dev server |
| The element is invisible or covered | `element_layers` |
| It broke on a narrow screen | `layout_stress` with the `widths` scenario |
| Never checked between the design widths | `layout_audit` with `widths` from `figma_sync.widths.suggested` |
| A ragged row: one block shorter than its neighbours, a card button off the line, an edge a couple of pixels off | `alignment` in the answer of `layout_audit` and `page_ready` — hints, look at each on a screenshot |
| Hover, intro, a transition is invisible | a session with `animations: "allow"`; the intro — `browser_goto` with `frames` |
| A style is overridden by something with `!important` that is not mine | `overriddenByStand` in `computed_styles` and `matched_rules` — a frozen session |
| The validator complains about library conventions | `validate_html` with `ignore` — the noise goes to `ignored` |
| It breaks on long text or a big list | `layout_stress` |
| Does the slider, the accordion, the button work | `interaction_audit` in a session with `animations: "allow"` |
| Is the animation honest | the same tool: `timing.smooth` and `durationMs` |
| What is wrong with this page at all | `audit` — the cheapest first step |
| Did I break something that used to work | `visual_baselines` → `visual_compare` |
| A form with a behavioural captcha (swipe, slider) does not pass from the stand | as intended: the stand browser shows up as automation (webdriver, software rendering). Check the form with the site's test switch for the captcha, the swipe itself is done by a human |
| The "Download" button worked but there is no file | `downloads` in the `browser_act` answer; to wait for it - `wait` with `value: "download"` |
| Waiting for loading with a guessed pause | `wait` with `expression`: a condition on the page instead of seconds |

## Rest, motion, acceptance

| Symptom | Tool |
|---|---|
| A button cannot be pressed, something lies on top | `layout_audit` with `settled: true`, then `element_layers` |
| A block rides over the header while scrolling | `layout_audit` with `settled: true`: `overPinned` |
| Card buttons sit at different heights | `settled`: `rowChildren` |
| Text in a button is off-center | `settled`: `glyphOffset` |
| The header is wrong before the first scroll | `page_ready`: `hints.initialState` |
| Unclear how an animation moves in the design | `motion_frames` |
| The animation on the page differs from the design | `motion_frames` with `url` |
| A Swiper or Vue warning in the console | `page_logs`: `likelyDefects` |
| Tabs or buttons do nothing, and the console is clean | `page_logs`: `scriptTampering` — the server (WAF) cut a script out |
| What causes the horizontal scroll | `layout_audit`: `documentOverflow.culprits` |
| A CSS edit is not visible after `reloaded: true` | `browser_goto`: `staleAssets`, then `bustAssets: true`; with `devServer` — HMR and a dev server restart |
| The header overlaps the content of a full shot | `screenshot` with `unstick: true` |
| A click went elsewhere, the next step waits in vain | `browser_act`: `hitElsewhere` in the click answer |
| Where is the element with this text, which file has the rule | `page_find`, with `in: "sources"` for CSS and JS |

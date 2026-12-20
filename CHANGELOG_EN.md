# Changelog

All notable changes, refactoring, and bug fixes are documented in this file.

## [2.3.0] - 2026-12-20

### ✏️ Board Vector Ink Layer (`BoardInkController` & `BoardInkService`)
* **Lightweight On-Board Drawing:** Draw directly on the board with Pen (`Shift` for straight lines), Line (`Shift` for 15° snap), semi-transparent Highlighter, Eraser, and Select & Move (unified lasso with cards + ink-only drag), 8 circular swatches + custom color picker (no undo/socket spam while dragging), and an "Above / Below cards" layer toggle.
* **Compact Disk Storage:** Strokes are simplified with RDP (`epsilon: 0.9`) and delta-encoded into `worlds/<world>/cluebook-gallery/ink_<boardId>.json`, keeping Foundry DB flags tiny (`inkMeta` ~100 bytes).
* **Shortcuts & Clipboard:** Full `Ctrl+Z` (EN/RU) undo support, `Ctrl+C`/`Ctrl+V` (EN/RU) cross-board copy/paste (safe alongside OS image paste), and `Delete`/`Backspace` confirmation dialog.
* **Safety & Per-Board Controls:** Moved "Clear All Drawings" into the `⋮` overflow menu (GM/creator only), blocks player drawing when the GM is offline with a status hint, adds a per-board `enableBoardInk` toggle, and syncs all 5 theme textures with board pan/zoom.

### 📥 Smart JSON Import v2.2 & 2-Mode AI Format Generator (`ImportExportService`)
* **Variant A Partial Merge (No Duplicates):** Re-importing updates only changed cards and stops duplicating existing cards on the board.
* **Link New Entries to Existing Cards:** Supports importing only new entries referencing existing cards, `@[Name]`/`@[id|Label]` mention resolution, folder/tag/link deduplication, and non-overlapping board auto-layout.
* **Preview, Rollback & 2 AI Prompt Modes:** Added a 2-step import preview dialog, an isolated import rollback snapshot (separate from `Ctrl+Z`), and format generation with or without links.

### 🎨 Default Theme Board Background & Adaptive Grid
* Added custom board background color (with auto-contrast grid tone and reset button) and grid selector (`None`, `Dots`, `Squares`) for the Default theme.
* **Adaptive Zoom LOD:** Grid spacing automatically doubles at low zoom levels (`--cb-board-grid-zoom`) to keep dots and squares crisp and clutter-free.

### ✨ Row Alignment, One-Time "What's New" Dialog & Stability Fixes
* **Row Alignment:** Added horizontal alignment actions (`align-top`, `align-middle`, `align-bottom`, and `distribute-horizontal`) on the whiteboard.
* **One-Time "What's New" Popup (`ClueBookWhatsNewDialog`):** Opens automatically once per user when opening ClueBook after updating to a new version, records `lastSeenVersion` upon closing, and can be reopened anytime from Settings or `api.showWhatsNew()`.
* **Polish & Fixes:** Hides empty-state overlay when drawings exist; removes the stray toolbar on the Workspaces tab; fixes controller leaks on tab switches, Live Sync interruptions during drawing, `flushSave` race conditions, workspace-switch state resets, and includes drawings in `recenterBoard` bounds.

## [2.2.0] - 2026-12-19

### 🎨 Atmospheric Theme Engine & 5 Handcrafted Visual Presets
* **Hybrid Theme Architecture (`ThemeService` & `styles/themes.css`):** Added a full theming engine supporting personal theme preferences and shared board themes controlled by the board creator (`creatorId`, "Follow shared board theme").
* **Visual Theme Picker & Custom Accent Toggle:** Added a visual preset grid in Settings with live texture preview swatches, plus a dedicated `useCustomAccent` toggle preserving custom accent compatibility.
* **Global UI Propagation:** Themes apply consistently across the main ClueBook window, edit dialog, tag manager, date picker, scene action dialog, hover popovers, context menus, mention dropdown, tracker widget, 3D share overlay, and floating FAB carousel.

### 🖼️ Custom Seamless Board Textures & Minimalist Icon Packs (`assets/themes/`)
* **Optimized Art Assets (79 files, ~1.1 MB total):** Replaced stock icons and synthetic CSS patterns with cohesive custom seamless board textures and minimalist icon sets (sidebar tabs, search group headers, folders, dead-NPC seals, main FAB emblem, and full radial carousel) across all 5 presets:
  * **Noir 1920s (`noir`):** Warm aged corkboard and crisp flat-vector brass/sepia icons with chalk-ivory board selection.
  * **Call of Cthulhu (`cthulhu`):** Damp coastal slate and stark minimalist occult relics with seafoam-jade board selection.
  * **Fantasy (`fantasy`):** Flat-lit cartographic parchment map and medieval RPG icons with warm gold-cream board selection.
  * **Steampunk (`steampunk`):** Prussian-blue engineering blueprint and Victorian industrial icons with brass-gold board selection.
  * **Cyberpunk / Sci-Fi (`cyber`):** Obsidian carbon PCB substrate and sharp tactical HUD icons with electric ice-cyan board selection.
* **Clean Minimalist Styling:** Removed cluttering decorative CSS corner brackets, fake tapes/stains, and harsh active-tab glows across every preset.

### 🌐 Localization & Bug Fixes
* **Full 4-Language Localization:** Added complete `en`, `ru`, `de`, and `fr` translations for all theme presets and settings with 100% key parity.
* **Consistent Portrait Visibility (Issue #13):** Normalized `showCardPortraits` checks across grid, board, list, compact views, hover popovers, and 3D share overlays so NPC and Location portraits respect the setting uniformly while keeping Gallery images visible.

## [2.1.1] - 2026-11-08

### 🖱️ Input Focus Fix & Whiteboard Event Isolation
* **Eliminated Input Focus Stealing:** Fixed `_boardUpHandler` unconditionally returning focus to the board window on every mouseup event across the document. The handler now strictly ignores mouseup events unless an active board manipulation was in progress (panning, linking, lasso, or card dragging) and never steals focus from active `input`, `textarea`, or `select` elements.
* **Edit Dialog Autofocus:** The first editable text field (e.g. NPC name, Location title, Note text) now automatically receives focus when opening `ClueBookEditDialog` for instant typing.

## [2.1.0] - 2026-10-30

### 🛡️ Data Integrity & Dual Foundry VTT v13 / v14 Compatibility (Issues #8, #9)
* **Centralized `WorkspaceRepository`:** Routed all `User` and `JournalEntry` flag mutations through a per-document write serialization queue (`#writeQueues`) with sibling-preserving merges, completely eliminating card/category overwrites in Foundry v14.365+.
* **Dual v13/v14 Safe Deletions & Self-Healing:** Added `assignDeletion()` (`ForcedDeletion` on v14, `"-=key": null` on v13) and automatic cleanup of corrupted `null` entries/folders in `_sanitizeData()`.

### ⏪ Global Undo System (Ctrl+Z / Cmd+Z Undo Service)
* **25-Step History & Coalescing:** Added `UndoService` with 850ms coalescing of rapid keystrokes/slider adjustments and fine-grained inverse dot-path rollbacks that never overwrite concurrent actions by other players on shared boards.
* **Window-Level Capture Listener:** Added a global `capture: true` keyboard handler (`window.addEventListener('keydown', ..., true)`) with immediate propagation suppression to prevent Foundry's canvas from inadvertently rolling back tokens when working within ClueBook.
* **Canvas Movement Rollback:** Instant canvas redraw when undoing card moves on the Whiteboard.

### 🔍 Smart Backlinks & Rich Hover Preview Popovers
* **Automatic Backlinks:** Added a collapsible "Mentioned In (N)" (`cb-backlinks-details`) section on cards with chips for cards referencing the current entry. Toggleable in module settings.
* **Rich Glassmorphic Hover Popover:** Hovering over backlink chips (`.cb-backlink-chip`), explicit link chips (`.cb-link-chip`), and inline `@mentions` (`.cb-mention-link`) displays a preview popover containing category color, title, task status / NPC health / location badges, portrait thumbnail (with Actor avatar fallback for NPCs), and text snippet.
* **Native Tooltip Elimination:** Stripped native `title` attributes from chips and links to prevent ugly default browser tooltips from obscuring the rich popover.
* **Viewport-Aware Fixed Positioning:** Uses `position: fixed !important` with dynamic measurement, automatic vertical flip when near screen bottom, and clamping to viewport edges.
* **Whiteboard Click Isolation:** Interacting with backlink chips or expanding the details section is isolated from whiteboard dragging logic.

### 🖼️ Whiteboard Enhancements, Backdrops & Card Zooming
* **Backdrop Mode for Gallery:** Added a "Backdrop" option for gallery cards with zero z-index and `pointer-events: none` on the artwork, enabling map underlays with unrestricted card placement and pin placement above. Controls are accessible via a corner menu handle `.cb-backdrop-menu-handle`.
* **Flexible Zoom Slider (10%–300%):** Expanded the card image zoom slider down to 10% (for creating miniatures and wide-angle overviews) and up to 300%, with a 4:3 preview container in the edit dialog matching card display 1:1.
* **Whiteboard Table of Contents:** Added a "Make Table of Contents" (`isToc: true`) setting for board labels, providing a quick navigation list on the whiteboard floating toolbar with smooth pan/zoom centering.
* **Double Click Edit for Labels:** Double clicking a whiteboard label opens the full editing dialog cleanly.

### 🔒 Access Control & Security Hardening (`WorkspaceAccessService`)
* **Unified Visibility Filtering (ACL):** Hidden cards, secret folders, and secret tags are now strictly filtered across tab counters, pin popovers, links, `@mention` autocomplete, task tracker, 3D overlay broadcasts, and JSON exports.
* **Read-Only Board Enforcement & Category Edit Fix (Issue #6):** Fixed card editing across category tabs and `personal_<userId>` notebooks, and enforced `isReadOnly` guards across board context menus and link actions.

### ✨ Community Feature Requests & UX Enhancements (Issues #1, #2, #10, #11)
* **Portraits on NPC & Location Cards (Issue #1):** Added a toggleable setting to display portraits/thumbnails resolved from linked `Actor`/`Scene` documents or custom images across Grid, Board, Table, and List views.
* **Flexible Time Mode (`Calendar & Timer` vs `Free Text`):** Added a mode switcher in Task & Timeline editors to support free-form text dates without Unix `1970` timestamps, plus manual Drag & Drop reordering for untimed/text items in `TrackerWidget`.
* **Detective Terminology (Issue #2):** Updated UI labels from RPG "Quests" to investigation-themed **"Tasks"** (`Tasks / Задачи / Aufgaben / Tâches`) across all 4 languages with 100% backward data compatibility.
* **Multi-Line Polaroid Captions (Issue #11):** Upgraded photo captions to multi-line `<textarea>` inputs with `white-space: pre-line` rendering.
* **Safe FAB Position & Reset Action (Issue #10):** Moved the default floating widget startup position above Foundry's `#players` box and added a "Reset Floating Widget Positions" button (`api.resetWidgetPositions()`).

### 🧹 Codebase Cleanup & CSS Isolation
* Extracted `MentionAutocompleteController`, deleted dead `styles/calendar.css` and unused methods/localization keys, and tightened root-scoped CSS rules.

## [2.0.1] - 2026-08-26

### 📢 Share Overlay & Player Clues
* **Fixed Automatic Clue Unhiding:** Broadcasting a card to players via "Share" (`showOverlay`) no longer unhides or mutates the card in the shared database. Cards remain in their defined visibility state and are copied to player boards only when a player explicitly clicks "+ Add Clue" in the overlay window.

### 📁 Folder Player-Specific Visibility
* **Folder Visibility Controls:** Added dedicated visibility controls (`fa-eye` / `fa-eye-slash` / `fa-user-lock`) to folder headers for the Game Master.
* **Nested Entry Isolation:** Hiding a folder from specific players now completely conceals both the folder section and all entries inside it (including tab badge counts and global search results).
* **Quick Toggle:** `Shift + Click` on the folder visibility button instantly toggles visibility without opening the dialog.

### 🖱️ Multi-Selection & Batch Actions Fixes
* **List Selection Preservation:** Fixed an issue where right-clicking an already-selected card in the list view cleared the active multi-selection.
* **Batch Player Visibility:** Added bulk player visibility configuration for multiple selected cards with support for individual player selection or instant `Shift + Click` toggle.
* **Board Multi-Card Menu Actions:** Added missing batch actions (Batch Edit, GM Visibility Toggle, Remove from Board, and Batch Delete) to the Canvas multi-selection right-click menu.
* **Atomic Batch Deletion:** Refactored group deletion to query workspace data models directly across tabs, ensuring 100% reliable cleanup independent of DOM state.

## [2.0.0] - 2026-08-17

### ⚡ Performance & Scalability (1,000+ Cards & Links)
* **Zero-Reflow Thread Engine:** Completely eliminated Layout Thrashing during card dragging. Card dimensions and link graphs are pre-indexed in memory, with 0 DOM queries and 0 `offsetWidth`/`offsetHeight` reads during mouse movement.
* **Incremental Link Updates:** Dragging a card (or group of cards) now updates only its connected threads instead of recalculating hundreds of lines across the whole board.
* **Instant Lasso Selection:** Lasso collision detection is now evaluated via fast in-memory AABB mathematical tests (<0.1ms for 1,000 cards).
* **Linear O(N+L) Data Pipeline:** Replaced nested entity lookups in `_processExplicitLinks` with `Map` hash structures.
* **Hardware-Accelerated Zoom & Pan:** Removed timer-based `textShadow` repaint hacks; pan and zoom now run directly on the GPU compositor at smooth 60+ FPS.

### 📁 Custom Folders & Sections
* **Structured Organization:** Create custom folders across all tabs ("Main Suspects", "Crime Scene Evidence", "Side Quests") with Drag & Drop sorting between folders and root lists.
* **Color Accents:** Custom color accents per folder (presets or custom palette).
* **1-Click Send to Board:** Instantly drop all cards from a folder onto the detective canvas in a neat grid.

### 🗂️ Versatile View Modes
* **1-Click Mode Switching:** Switch seamlessly between sticky Cards (`Cards`), compact CRM-style Table (`Table`), and two-line List (`List`).
* **Intelligent Column Extraction:** The Table view dynamically extracts key properties (locations, NPC attitudes, deadlines, timestamps) per tab.
* **Persistent Preferences:** The chosen view mode persists per tab in user settings.

### 🎯 Smart Investigation Board & Navigation
* **Auto-Fit Camera:** The `[ 🎯 ]` target button calculates the bounding box of all cards on canvas, smoothly centering and scaling the camera to fit the entire investigation within the viewport.
* **Per-Board Camera Memory:** Panning coordinates and zoom levels are remembered individually for each workspace.

### 🖱️ Context Menu & Multi-Selection
* **Full-Featured Right-Click Menu:** Rapid access to edit, jump to linked Actor/Scene, broadcast to player overlay, track in widget, move to folders, and delete.
* **Enhanced Multi-Selection:** Select multiple cards using `Ctrl+Click`, `Shift+Click`, `Ctrl+A`, and lasso selection.
* **Floating Selection HUD:** Bottom toolbar showing active count with batch actions.
* **Instant GM Visibility Toggle:** `Shift + Right Click` on any card immediately toggles its visibility for players without opening modal dialogs.

### 🖼️ Multimedia & Gallery
* **Dedicated Gallery Tab:** Built a full-featured visual tab for investigation photos, evidence, and clues with an adaptive thumbnail grid.
* **Clipboard Paste (Ctrl+V):** Paste images directly from the clipboard onto the board (under cursor) or into the gallery list with automatic upload.
* **Dual Frame Aesthetics:** Support for retro Polaroid frames (`polaroid`) with handwritten captions and modern frameless cards (`frameless`).
* **Smart Image Cropping & Positioning:** Configurable image fit modes (`contain` / `cover`) and focal point positioning (`center`, `top`, `bottom`).
* **Batch Drag & Drop:** Upload single files or batches of photos directly from your desktop onto the board or list view with automatic layout alignment.
* **Foundry Document Drag & Drop:** Dropping Actors or Items automatically creates image cards using their portrait tokens.
* **Realistic Detective Corkboard Tilt:** Every photo sent to the board (via Ctrl+V, file drops, or context menu) automatically receives a subtle natural tilt between ±4°, creating a genuine detective investigation board atmosphere.
* **Isolated Media Storage:** Secure file management via `MediaService` (`worlds/[world-id]/cluebook-gallery/`) with GM-socket proxy fallback for non-GM players.
* **Lightbox Image Viewer:** High-resolution fullscreen photo inspector accessible with a single click.
* **Board Layering Priority:** Option to auto-stack gallery photos beneath note cards (`galleryAlwaysBelow`).

### 📌 Interactive Pins & Map Markers
* **Alt + Click Fast Placement:** Instantly drop pin markers anywhere on the board or on top of maps/images with a single click and automatic editor focus.
* **Compact Board Pins:** New lightweight pin entity for maps, tactical locations, and key clue hotspots.
* **Rich Icon Set:** Customizable FontAwesome icons (pushpins, map markers, skulls, stars, crosshairs, fire, keys, shields) with individual color controls.
* **Visual Themes:** Transparent, dark frosted glass (`dark-glass`), and light frosted glass (`light-glass`).
* **Rich Info Popovers:** Contextual popovers on click/hover with enriched text, GM notes, and clickable links.

### 🏷️ VisionOS Board Labels & Headings
* **Inline Editing (Double Click):** Edit label headings directly on the board with seamless inline inputs without opening a modal dialog.
* **Board Organization:** Large decorative headings and plaques to partition detective board zones.
* **Glassmorphism Design:** Apple VisionOS frosted glass (`glass`), solid backdrop (`solid`), and pure floating text (`transparent`).
* **Typography Control:** Font family selection (`Caveat`, `Inter`, `Courier Prime`, `Cinzel`), pixel-precise font size, and text color picker.

### 🎛️ Smart Status Filters & Chronological Sorting
* **Task & NPC Status Filters:** Interactive pill filters for tasks (`[ All | ⏳ In Progress | ✅ Completed | ❌ Failed ]`) and NPC life states (`[ All | 💚 Alive | 💀 Dead | ❓ Unknown ]`).
* **1-Click Quick Quest Status Switcher:** Clicking the quest status badge opens a rapid status menu.
* **Chronological Sorting:** Select display order (`Early first`, `Late first`, `Manual order`) with persistent state.

### ⚙️ Workspace Customization
* **Per-Board Hidden Tabs:** Hide irrelevant tabs for specific workspaces to streamline scenario tracking.
* **Tab Micro-Badges:** Compact counter badges on navigation tabs indicating card counts.

### 🛡️ Strict Foundry VTT v14 Standards
* **ApplicationV2 & DataModel:** Modern Foundry v14 architecture with strict schema validation.
* **ForcedDeletion Migration:** Replaced deprecated `-=key` deletion syntax across all actions with `new foundry.data.operators.ForcedDeletion()`.
* **Strict CSS Scoping:** Enforced 100% selector scoping under module roots.
* **Full Multilingual Localization:** 100% key parity across English, Russian, German, and French.

### 🎨 UI/UX Fixes & Stability
* **Dangling Link Labels Fix:** Connection lines and label badges are now strictly isolated to render only when both linked cards are actively visible on the board canvas.
* **Smooth Geometric Zoom & Sync:** Upgraded board zoom to scale geometrically with full camera synchronization, impervious to concurrent data updates during mouse wheel rolling.
* **Natural Link Word-Wrapping:** Fixed mid-word line breaking (`word-break: normal; overflow-wrap: break-word;`), ensuring links wrap between whole words rather than breaking arbitrary syllables across letters.
* **Card Controls Visibility:** Fixed card action buttons (`.entry-controls`) clipping against card boundaries.
* **Canvas Text Selection Prevention:** Added `user-select: none` to the board canvas to prevent accidental text selection of the window during panning and dragging.
* **Isolated Button Clicks:** Enhanced event propagation on card control buttons to guarantee instant click response without triggering card dragging or lasso.

## [1.1.2] - 2026-08-10

### ✨ New Features & UX Improvements
* **Collaborative Board Sync:** Implemented smart Live Sync deferral. If you are actively dragging a card, lasso-selecting, panning the camera, or drawing a link, any background updates from other players are gracefully deferred until your action is complete. This completely eliminates the jarring issue of cards "dropping" from your cursor during a drag.

### ⚡ Performance
* **Calendar Time Rendering:** Optimized UI updates when calendar time is running continuously. The widgets will now only re-render when the actual displayed minute changes, eliminating freezes and high CPU load during fast-forward or real-time seconds ticking.

### 🌐 Localization
* **i18n Completion:** Finished replacing all remaining hardcoded strings with localization variables. Full multi-language support across the entire interface.

## [1.1.1] - 2026-08-09

### ✨ New Features
* **Native Calendar Fallback:** Added a built-in Gregorian calendar fallback. The advanced date picker widgets and timeline synchronization will now work perfectly even if no external calendar modules (like SimpleCalendar or Calendaria) are installed.

### 🏗 Refactoring & Architecture
* **Strict DOM Safety:** Completely removed all legacy DOM mutations (`innerHTML`) and jQuery dependencies. Replaced them with safe native ESNext DOM APIs (`document.createElement`, `DOMParser`) to guarantee XSS protection and strict compliance with Foundry V14 architecture standards.
* **Error Boundaries:** Wrapped all global `Hooks` callbacks in `try/catch` statements to ensure that an isolated module failure will never crash the core Foundry canvas.

### 🐛 Bug Fixes
* **V14 UI Controls Crash:** Fixed a crash during the `getSceneControlButtons` hook initialization (`Cannot read properties of undefined (reading 'tokens')`) by safely delaying the active control lookup in Foundry V14.
* **Edit Dialog UI:** Fixed an issue in the Edit Dialog where textareas wouldn't expand. They now dynamically stretch to fill the available vertical space, eliminating empty gaps at the bottom.

### 🎨 UI & UX Improvements
* **Edit Dialog Tags:** Moved the tags input group to the very bottom of the edit dialog for better accessibility. The autocomplete dropdown now opens upwards.
* **Module Settings:** Added an "About" footer to the settings menu containing helpful links to the GitHub repository, Discussions board, and Boosty.

## [1.1.0] - 2026-08-02
* **Accessibility:** Completely overhauled the card hiding system. Replaced the simple "Hide" toggle with an advanced "Visibility" menu allowing you to select individual players who can see the card.

### ✨ New Features
* **Settings Reorganization:** Completely overhauled the settings window for better clarity, splitting options into distinct categories (Appearance, Quick Access, Time Widget, Tracker Widget).
* **FAB Customization:** Added the ability to choose which specific buttons appear in the Quick Access (FAB) menu. You can also now completely disable the Tracker feature.
* **Upcoming Events Tracker:** Added a new floating widget to track upcoming events and quests with deadlines.
  * The tracker is accessed via a new button in the FAB (Quick Add) menu.
  * Players can individually choose which events to track by clicking the new "star" button on Entry Cards (Quests & Timeline).
  * Tracker settings are personalized for each user, including an option to show or hide overdue deadlines.
  * Mentions and UUID links inside the Tracker widget are now fully clickable and automatically open the target entry.
* **Personal Board:** Added the ability to completely delete/clear the Personal Workspace from the Workspaces settings tab.
* **Board:** Added the ability to mass pin or unpin a selected group of cards via the Right-Click Context Menu.
* **Integration:** Added full support for the `Calendaria` module (alongside Simple Calendar), including weather and time synchronization.
* **Localization:** Added German (de) and French (fr) translations.
* **UI/UX:** Completely removed ClueBook's internal time widget and its settings to prevent feature duplication with dedicated calendar modules.
* **Architecture:** Abstracted `TimeService` and `TrackerService` for encapsulated and independent date handling and event tracking.
* **Architecture:** DRY refactored `api.openApp` to unify and centralize internal navigation and tab detection.
### 🐛 Bug Fixes
* **JSON Import:** 
  * Fixed a bug where the UI would hang indefinitely during import. The dialog now correctly closes and passes the data using native `DialogV2.wait`.
  * Importing an entry with an ID that already exists in the board now correctly overwrites the old entry instead of duplicating it or ignoring it.
* **UUID Parsing:** Fixed a bug that prevented inner UUIDs for `JournalEntryPage` and `Item` from parsing correctly when pasted into entry texts.
* **AI Prompt:** Updated the AI JSON generator prompt to mention generic calendar modules instead of hard-coded Simple Calendar.

## [1.0.3] - 2026-07-31

### 🏗 Refactoring & Architecture
* **Styles Modularization:** The monolithic `style.css` has been split into logical modules: `core.css`, `cards.css`, `board.css`, `settings.css`, `components.css`.
* **Scripts Modularization:** The massive `app-actions.js` file has been deprecated. The logic is now distributed across multiple mixins:
  * `entry-actions.js`
  * `workspace-actions.js`
  * `integration-actions.js`
  * `board-actions.js`
  * `app-dragdrop.js` (Drag & Drop logic extracted from `app.js`)
* **Templates Split (Partials):** The bulky `content.hbs` has been broken down into convenient `partial` files:
  * `entry-card.hbs`
  * `tab-workspaces.hbs`
  * `tab-settings.hbs`
  * `tab-board.hbs`
* **Code Cleanup:** Removed leftover legacy code from an unfinished folder feature (deleted `_onAddFolder` and `_onToggleFolder` methods, and removed over 200 lines of CSS from `cards.css`).
* **DRY Principle:** Created a centralized utility `ClueBookApp._formatSCTimestamp()` for formatting `SimpleCalendar` dates. All duplicated code blocks across different files have been replaced with this utility call.

### ✨ New Features
* **Tag Settings:** Added a new setting in the "Integrations" section — "Hide Tags on Cards (Keep Filter)". This allows you to visually hide tags on the entries themselves while retaining the ability to filter by them.
* The original "Hide Tags" option has been renamed to "Hide Tags System (Completely)" for clarity.

### 🐛 Bug Fixes
* **Read-Only Mode:** Fixed the read-only display logic. The separation of templates into partial files had broken the relative Handlebars paths (`../isReadOnly`). Replacing them with `@root.isReadOnly` restored full functionality.
* **Visibility Button and GM Secrets:** Fixed the disappearing "Hide from players" button and the broken "GM Secret" section by correcting the context of `isGM` and `settings` (replaced `../` with `@root.`) in `entry-card.hbs`.
* **Color Error (HTML Console Warning):** Fixed the `<input type="color">` console warning: `The specified value "" does not conform to the required format`. Added default values `widgetColor: "#7b61ff"` and `widgetColor2: "#4527a0"` to `DEFAULT_SETTINGS` in `app.js`.

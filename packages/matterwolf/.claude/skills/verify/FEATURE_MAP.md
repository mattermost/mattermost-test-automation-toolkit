# Mattermost UI Feature Map

Locators for `/verify` plans (`verify_ui.mjs --feature-map <route or feature>`), taken from Mattermost's Playwright page
objects (`e2e-tests/playwright/lib/src/ui/`) and webapp source at mattermost/mattermost@b48c8d34db (master, 2026-12-04).
`scripts/check_feature_map.mjs <mattermost checkout>` checks every `testid` / `css #id` against the source at that pin.
Role names are checked only by running plans on the pinned image: composer and attach controls at b48c8d3, the rest at 077e844.
Prefer role + name; `testid` / `css` are the fallback. `<...>` is a placeholder.

## Channels and Left Sidebar

- **Routes:** `/<team>/channels/<channel>`, `/<team>/channels/town-square`, `/<team>/channels/off-topic`, `/<team>/threads`, `/<team>/drafts`
- **Selectors:**
  - Sidebar: `css #SidebarContainer`, main channel view: `testid channel_view`
  - Channel item: `css #sidebarItem_<channel name>`, or `role link` with the channel display name (e.g. `"Town Square"`)
  - Channel options: `role button` `"Channel options for <channel name>"` (internal name, e.g. `town-square`; only after hovering the item)
  - Threads / Drafts: `css #sidebarItem_threads`, `css #sidebarItem_drafts` (Drafts only once a draft exists)
  - Browse or create channels: `css #browseOrAddChannelMenuButton`, then `text "Browse channels"` / `text "Create new channel"`
  - Browse Channels dialog: `role dialog` `"Browse Channels"`, search `role textbox` `"Search channels"`, `role checkbox` `"Hide Joined"` / `"Hide Archived"`, `role button` `"Create New Channel"`
  - New channel dialog: `role dialog` `"Create a new channel"`
  - Unread filter: `testid sidebar-unread-filter-button`
- **Keyboard shortcuts:**
  - `Alt+Up` / `Alt+Down`: previous / next channel; `Alt+Shift+Up` / `Alt+Shift+Down`: previous / next unread channel
  - `Ctrl+Shift+U`: toggle unread / all channels; `Shift+Esc`: mark all messages as read
  - `Ctrl+Shift+L`: focus the post composer (macOS: `Cmd` for `Ctrl`, `Option` for `Alt`, throughout)

## Channel Switcher

- **Routes:** any `/<team>/*` route
- **Selectors:**
  - Trigger: `role button` `"Find Channels"`
  - Dialog: `role dialog` `"Find Channels"`, input `role combobox` `"quick switch input"`
  - Results: `role option`; one result: `testid <channel name>`
- **Keyboard shortcuts:**
  - `Ctrl+K`: open the switcher; `ArrowUp` / `ArrowDown`, `Enter`: pick; `Escape`: close

## Post Composer, Reactions, Bookmarks and RHS Threads

- **Routes:** `/<team>/channels/<channel>`, `/<team>/pl/<post_id>` (permalink)
- **Selectors:**
  - Composer: `testid post-create`, textbox `testid post_textbox`, send `testid SendMessageButton`
  - Composer `+`: `role button` `"Message options"` (`testid agent-composer-menu-button`) opens `role menu` `"Message options"` with `role menuitem` `"Attach files"` (name starts with it) and `"Hide formatting"` / `"Show formatting"`
  - Formatting bar (shown by default): `label "select an emoji"`, `label "Message priority"`; once hidden, these are `role menuitem` `"Emoji"` / `"Message priority"` in the `+` menu. Schedule: `label "Schedule message"`
  - Posts: `testid postView` (one per post), message text `testid post-message-text`, post by id `css #post_<post_id>`
  - Post hover menu (inside the post): `role button` `"add reaction"`, `"reply"`, `"save message"`, `"more"` (scope to the post: `"save"` alone also matches the header's `"Saved messages"`); the "more" menu is `role menu` `"Post extra options"` with `role menuitem` entries
  - Reaction on a post: `role button` `"Add a reaction"` (exact); emoji picker `role dialog` `"Emoji Picker"`, search `placeholder "Search emojis"`
  - Bookmarks bar (only once the channel has a bookmark): `testid channel-bookmarks-container`, `role button` `"Add a bookmark"`, then `role menuitem` `"Add a link"` / `"Attach a file"`
  - RHS: `css #sidebar-right`, reply composer `testid comment-create` (textbox `testid reply_textbox`), posts `testid rhsPostView`, `role button` `"Close"` / `"Expand Sidebar Icon"`, follow `role button` `"Follow"` / `"Following"` (`"Following"` can match twice: use `count`)
- **Keyboard shortcuts:**
  - `Enter`: send; `Shift+Enter`: newline; `Up` in an empty composer: edit last message; `Shift+Up`: reply to last message
  - `Ctrl+Alt+E`: emoji / GIF picker; `Escape`: close picker, cancel edit, close RHS

## Channel Header and Channel Settings

- **Routes:** `/<team>/channels/<channel>`
- **Selectors:**
  - Header bar: `css #channel-header`, title `css #channelHeaderTitle`, channel menu button `css #channelHeaderDropdownButton`
  - Channel menu: `role menu` matching `/Channel Menu/i`, `role menuitem` `"Open in new window"`, `"View Info"`, `"Mute Channel"` / `"Unmute Channel"`, `"Notification Preferences"`, `"Channel Settings"`, `"Bookmarks Bar"` (submenu `"Add a link"` / `"Attach a file"`), `"Members"` (opens the members RHS), `"Move to..."`, `"Leave Channel"`, `"Archive Channel"`. There is no Edit Header or Convert item in this menu.
  - Header quick actions: `role button` `"Members"` (`css #member_rhs`), `"Pinned messages"` (`css #channelHeaderPinButton`, only once a post is pinned), `"Channel files"` (`css #channelHeaderFilesButton`), `"View Info"` (`css #channel-info-btn`); empty header: `role button` `"Add a channel header"` (after the channel finishes loading; opens Edit Header)
  - Dialogs: `role dialog` `"Channel Settings"` (tabs `"info"`, `"configuration"`, `"archive channel"`; convert with the `"Private Channel"` toggle button), `"Notification Preferences"`, `/Edit Header/` (input `placeholder "Enter the Channel Header"`, `role button` `"Save"` / `"Cancel"`)
- **Keyboard shortcuts:**
  - `Ctrl+Alt+I` (macOS `Cmd+Shift+I`): view channel info; `Escape`: close menu or dialog

## Team and Channel Members and Permissions

- **Routes:** `/<team>/channels/<channel>` (menus, dialogs, RHS), `/admin_console/user_management/permissions/system_scheme`
- **Selectors:**
  - Team menu button: `css #sidebarTeamMenuButton`; menu `css #sidebarTeamMenu` with `role menuitem` `"Team settings"`, `"Manage members"`, `"Leave team"`, `"Create a team"`, `"Join another team"`; invite item name is `"Invite people Add or invite people to the team"`
  - Invite dialog: `role dialog` `"Invite people to <Team display name>"`, input `role combobox` `"Invite People"`, `role button` `"Invite"` (exact)
  - Team settings dialog: `role dialog` `"Team Settings"`; manage members dialog: `css #teamMembersModal`
  - Add people to a channel: `role dialog` matching `/Add people to/`, `role button` `"Add"` (exact); "Already in channel" text on members already in it
  - Channel members RHS (header `"Members"` button): `role button` `"Manage"`, `role button` `"Add"` (exact)
- **Keyboard shortcuts:**
  - `Escape`: close a member/invite dialog or the RHS

## Direct and Group Messages

- **Routes:** `/<team>/messages/@<username>`, `/<team>/messages/<dm_or_gm_channel_name>`
- **Selectors:**
  - Sidebar `+` for direct messages: `role button` `"Write a direct message"`
  - Dialog: `role dialog` `"Direct Messages"`, search `role combobox` `"Search for people"`, results `testid more-modal-list`, rows `testid direct-message-row` (`testid group-message-row` for existing group messages), selected chips `role button` `"Remove <username>"`, `role button` `"Go"`; member limit text `css #multiSelectHelpMemberInfo`
  - Close a DM/GM from the sidebar: channel options button, then `role menuitem` `"Close Conversation"`
- **Keyboard shortcuts:**
  - `Ctrl+Shift+K`: open the Direct Messages dialog; `Escape`: close it

## Search

- **Routes:** `/<team>/channels/<channel>` (results in the RHS)
- **Selectors:**
  - Search box: `css #searchFormContainer` (opens `css #searchBox`), input `label "Search messages"`, `role radio` `"Messages"` / `"Files"`, clear `testid input-clear`, close `testid searchBoxClose`
  - Hints: `css #searchHints`, highlighted hint `testid suggestion-selected`
  - Results: `css #searchContainer`, items `testid search-item-container` (one per result: use `count`), files tab `role tab` matching `/^Files/`, jump `role link` `"Jump"`
  - Global header: `role button` `"Recent mentions"`, `"Saved messages"`
- **Keyboard shortcuts:**
  - `Ctrl+Shift+M`: recent mentions; `Enter`: run the search; `Escape`: close hints

## User Profile and Settings

- **Routes:** `/<team>/channels/<channel>` (dialogs), `/login`, `/signup_user_complete`
- **Selectors:**
  - Account menu button: `role button` `"User's account menu"` (`css #userAccountMenuButton`); menu `css #userAccountMenu` with `role menuitem` `"Profile"`, `"Online"`, `"Away"`, `"Offline"`, `"Log out"`, `"Set custom status"`; Do Not Disturb `css [id="userAccountMenu.dndMenuItem"]`
  - Settings: global header `role button` `"Settings"` opens `role dialog` `"Settings"` with `role tab` `"notifications"`, `"display"`, `"sidebar"`, `"advanced"` (matching `role tabpanel` names)
  - Profile: `role dialog` `"Profile"`, `role tabpanel` `"Profile Settings"` / `"Security"`, tab buttons `css #profileButton` / `css #securityButton`, each field opens with `role button` `"<Field> Edit"` (e.g. `"Full Name Edit"`), then `role textbox` `"First Name"`, `"Last Name"`, `"Username"`, `role button` `"Save"`, cancel `testid cancelButton`, picture `testid uploadPicture` / `testid saveSettingPicture`; security `css #currentPassword` (after its Edit)
  - Close any of them: `role button` `"Close"`
- **Keyboard shortcuts:**
  - `Ctrl+Shift+A`: open Settings; `Escape`: close

## File Upload and Attachments

- **Routes:** `/<team>/channels/<channel>`, `/<team>/messages/<target>`
- **Selectors:**
  - Attach: composer `+`, then `role menuitem` `"Attach files"`; file input `css input[type="file"]` (inside `testid post-create`)
  - Pending uploads (not live-checked: the runner cannot upload): `testid file-preview-container`, items `testid file-preview-item`, remove `testid file-preview-remove`
  - Posted attachments: `testid fileAttachmentList` (inside the post), download `role link` `"download"`
  - Channel files RHS: header `role button` `"Channel files"` (`css #channelHeaderFilesButton`)
- **Keyboard shortcuts:**
  - `Ctrl+U`: open the file picker; `Escape`: close a preview

## System Console

- **Routes:** `/admin_console`, `/admin_console/about/license`, `/admin_console/site_config/localization`, `/admin_console/environment/web_server`, `/admin_console/user_management/users`, `/admin_console/user_management/permissions/system_scheme`, `/admin_console/plugins/plugin_management`, `/admin_console/experimental/features`
- **Selectors:**
  - Page: `css #adminConsoleWrapper`, top bar `testid backstage-navbar` (back link `testid backstage-navbar-back`)
  - Sidebar: `testid admin-sidebar`, search `placeholder "Find settings"`, categories `testid about`, `testid reporting`, `testid user_management`, `testid environment`, `testid site`, `testid authentication`, `testid plugins`, `testid integrations`, `testid compliance`, `testid experimental`; inside a category, `role link` with the exact section name
  - Save: `testid saveSetting` (`role button` `"Save"`)
  - Users (`user_management/users`): rows `testid listTableBodyRow`, cells `testid emailColumn`, `testid usernameColumn`, `testid actionsColumn` (its `role button` opens the user's action menu)
  - Permissions (`user_management/permissions/system_scheme`): `text "System Scheme"`, sections `css #systemAdministratorsSection`, `css #teamAdministratorsSection`, `css #channelAdministratorsSection`, rows `testid permissionRow`
  - Plugins (`plugins/plugin_management`; cards not live-checked, needs an installed plugin): plugin file input `css input[type="file"]`, one plugin `testid <plugin id>` with `text "Enable"` / `text "Remove"`; `role dialog` `"Remove plugin?"`
  - Banners: `role alert`
- **Keyboard shortcuts:**
  - `Escape`: close confirmation dialogs

## Autocomplete surfaces

- **Routes:** `/<team>/channels/<channel>`, `/<team>/messages/@<username>`, `/<team>/threads`, `/<team>/drafts`, `/<team>/scheduled_posts`
- **Selectors:** (every surface shows the same list: `role listbox` `"Suggestions"`, `role option` `"@<username>"` under `role group` `"Channel Members"`, `~` channels under `role group` `"Other Channels"` when not joined; the textbox is a plain textarea or the WYSIWYG editor, per the user's `display_settings` `wysiwyg_editor` preference, and `fill` works on both)
  - Center composer and DM: `testid post_textbox`
  - RHS thread reply: open with `role button` `"1 reply"` (the reply-count button on the root post; the number varies), then `testid reply_textbox`
  - Edit post, center: click `testid post_textbox` while empty, `press ArrowUp` on it, then `testid edit_textbox`
  - Edit post inside the RHS thread or the Threads view: same, from an empty `testid reply_textbox`, then `testid edit_textbox` (a saved reply draft stops the `ArrowUp` edit)
  - Threads view: `role link` `"Thread by <username>"`, then `testid reply_textbox` (only followed threads with a reply are listed)
  - Drafts view: tabs `"Drafts"` / `"Scheduled"`; a channel draft row is `role link` `"draft in <channel display name>"` and opens the channel with the draft in `testid post_textbox`; a thread-reply draft row opens the RHS with the draft in `testid reply_textbox`
  - Scheduled posts (`/<team>/scheduled_posts`, needs `ScheduledPosts` on): edit button `css #draft_icon-pencil-outline_edit` (its `role button` name is an icon glyph), then `testid edit_textbox`
  - Search box: open with `css #searchFormContainer`, input `role searchbox` `"Search messages by keyword"`; `from:` lists users (`role option` `"verify_member"`, exact false), `in:` lists only joined channels (`role option` `"Off-Topic"`)
  - Forward post modal: click `testid post-message-text` (`nth` picks the post; a system message has no Forward), `role button` `"more"` (exact), `role menuitem` `"Forward"`, comment textbox `css #forward_post_textbox` (`@` only)
  - Channel Settings dialog (info tab): `role button` `"<channel> channel menu"`, `role menuitem` `"Channel Settings"`, purpose `role textbox` `"Enter a purpose for this channel (optional)"` (`@` only)
  - Not reachable by the runner: `/_popout/channel/...` throws `Cannot read properties of null (reading 'postMessage')` without a `window.opener`
- **Keyboard shortcuts:**
  - `Up` in an empty composer: edit the last own post

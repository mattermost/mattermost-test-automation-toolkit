# Mattermost UI Feature Map

Reference map for `/verify` plans (`verify_ui.mjs --feature-map <route or feature>`).
Prefer ARIA role/name locators first; fall back to `testid` / `css` only when no accessible name exists.

## Channels and Left Sidebar

- **Routes:** `/<team>/channels/<channel>`, `/<team>/channels/town-square`, `/<team>/channels/off-topic`
- **Selectors:**
  - App container: `css #app-content`, main channel view: `role main`, sidebar nav: `role navigation` (`testid lhsNavigator` / `css #SidebarContainer`)
  - Channel item link: `role link` with channel display name (e.g. `"Town Square"`, `"Off-Topic"`)
  - Category sections: `testid sidebar-droppable-category`
  - Browse / Create channel button: `role button` `"Browse or create channels"` / `"Add channels"` (`testid lhsBrowseOrCreateChannel`)
  - Unread filter / threads / drafts nav: `role link` `"Threads"`, `"Drafts"`
- **Keyboard shortcuts:**
  - `Alt+Up` / `Alt+Down` (or `Option+Up` / `Option+Down`): previous / next channel
  - `Alt+Shift+Up` / `Alt+Shift+Down`: previous / next unread channel
  - `Ctrl+Shift+L` / `Cmd+Shift+L`: focus post composer
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`: see joined public/private channels and can browse/join public channels; create public/private channel actions depend on team permissions.
  - `guest`: sees only explicitly assigned channels; cannot browse public channels or create channels (`Add channels` / `Browse Channels` restricted).

## Channel Switcher

- **Routes:** Available from any `/<team>/*` route (renders inside portal `[role="dialog"]`)
- **Selectors:**
  - Trigger button: `role button` `"Find channel"` (`testid channelSwitcherButton`)
  - Modal dialog: `role dialog` `"Find Channels"` (`testid channelSwitchModal`)
  - Filter input: `role textbox` / `placeholder "Type to find a channel..."` (`testid switchChannelInput`)
  - Result options: `role option` inside `role listbox` (`testid switchChannelList`)
- **Keyboard shortcuts:**
  - `Cmd+K` / `Ctrl+K`: open channel switcher
  - `ArrowUp` / `ArrowDown`, `Enter`: select highlighted channel; `Escape`: close dialog
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`: searches joined channels, unjoined public channels on the team, and DM/GM partners.
  - `guest`: searches only joined channels and permitted DM/GM users (unjoined public channels are excluded).

## Post Composer, Reactions, Bookmarks and RHS Threads

- **Routes:** `/<team>/channels/<channel>`, `/<team>/pl/<post_id>` (permalink)
- **Selectors:**
  - Main post composer: `role textbox` `"write to <channel>"` (`testid post_textbox`), send button: `role button` `"Send Now"` (`testid SendMessageButton`)
  - Post list & items: `testid postListContent`, individual post `testid postView`, post text `testid postMessageText`
  - Post hover actions: `role button` `"Add Reaction"` (`testid postReactionButton`), `"Reply"` (`testid commentIcon`), `"Save"` / `"Remove from Saved"` (`testid flagIcon`), `"More"` (`testid dotMenuButton`)
  - Emoji picker portal: `role dialog` / `testid emojiPicker`
  - Bookmarks / Channel bookmarks bar: `testid channel-bookmarks-container`, add bookmark button `role button` `"Add a bookmark"`
  - RHS Thread / Comment reply: `css #rhsContainer`, RHS composer `testid reply_textbox`, follow thread button `role button` `"Follow"` / `"Following"`
- **Keyboard shortcuts:**
  - `Enter`: send post (when enter-to-send is enabled); `Shift+Enter`: newline
  - `ArrowUp` in empty composer: edit last own post
  - `Escape`: close emoji picker / cancel edit / close RHS
- **Actor-role expectations:**
  - `system_admin`: full post, edit/delete any post, pin, react, bookmark, and thread access (even in read-only / moderated channels if permitted).
  - `team_admin`, `channel_admin`: manage pins and bookmarks in administered scopes; delete posts per channel/team moderation policy.
  - `member`: create, edit/delete own posts (subject to policy), react, reply in threads, add bookmarks unless channel permissions restrict posting/bookmarks.
  - `guest`: can post, react, and reply only in assigned non-read-only channels; cannot manage channel bookmarks unless explicitly granted.

## Channel Header and Channel Settings

- **Routes:** `/<team>/channels/<channel>`
- **Selectors:**
  - Header bar: `css #channel-header`, channel title menu button: `role button` `"<Channel Name> channel menu"` (`testid channelHeaderDropdownButton`)
  - Header dropdown portal: `role menu` (`testid channelHeaderDropdownMenu`) with menu items `"View Info"`, `"Notification Preferences"`, `"Edit Channel Header"`, `"Rename Channel"`, `"Convert to Private Channel"`, `"Archive Channel"`, `"Leave Channel"`
  - Header quick actions: `role button` `"Members"` (`testid member_rhs`), `"Pinned posts"` (`testid channelHeaderPinButton`), `"Channel Files"` (`testid channelHeaderFilesButton`), `"Info"` (`testid channelHeaderInfoButton`)
  - Edit header / rename / archive modals: `role dialog` with `role button` `"Save"` / `"Confirm"` / `"Cancel"`
- **Keyboard shortcuts:**
  - `Escape`: close channel menu or header modal
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`: see channel management items (`Rename Channel`, `Edit Channel Header`, `Convert to Private Channel`, `Archive Channel`, `Channel Settings`) per role scope.
  - `member`: sees `View Info`, `Notification Preferences`, `Leave Channel` (not `town-square`); edit/archive items are hidden when restricted by scheme permissions.
  - `guest`: sees `View Info`, `Notification Preferences`, `Leave Channel`; cannot rename, edit purpose/header, convert, or archive channels.

## Team and Channel Members and Permissions

- **Routes:** `/<team>/channels/<channel>` (modals & RHS), `/admin_console/user_management/permissions`
- **Selectors:**
  - Team menu button: `role button` `"<Team Name> team menu"` (`testid sidebarHeaderDropdownButton`)
  - Team menu items (`role menu`): `"Invite People"`, `"Team Settings"`, `"Manage Members"`, `"Leave Team"`
  - Invite People modal: `role dialog` (`testid invitationModal`), user search input `testid inviteUsersInput`, invite button `role button` `"Invite"`
  - Manage Team / Channel Members modal: `role dialog` (`testid teamMembersModal` / `testid channelMembersModal`), member role dropdown button (`"Member"` / `"Channel Admin"` / `"Team Admin"`), `"Remove from Channel"` / `"Remove from Team"`
  - Channel Members RHS: `testid channelMembersRHS`, `"Add"` button `role button` `"Add"` (`testid addMembersButton`)
- **Keyboard shortcuts:**
  - `Escape`: dismiss member/invite modal or RHS
- **Actor-role expectations:**
  - `system_admin`: can invite users, add/remove members, and promote/demote any team or channel admin across teams/channels.
  - `team_admin`: can manage team settings, invite members (when allowed), and promote/demote `team_admin`/`channel_admin`/`member` within the administered team.
  - `channel_admin`: can add/remove channel members and promote/demote channel admins within the administered channel; cannot alter team-level roles.
  - `member`: can view member lists and add members to public/private channels only if permissions allow; cannot change member roles or open Team Settings.
  - `guest`: can view members in assigned channels; cannot invite users, manage team members, or change roles.

## Direct and Group Messages

- **Routes:** `/<team>/messages/@<username>`, `/<team>/messages/<dm_or_gm_channel_name>`
- **Selectors:**
  - Sidebar Direct Messages section & `+` button: `role button` `"Write a direct message"` (`testid directChannelAddButton` / `testid moreDirectChannels`)
  - Direct Messages modal: `role dialog` `"Direct Messages"` (`testid moreDmModal`), user filter `role combobox` / `placeholder "Search for people"`, `"Go"` button `role button` `"Go"` (`testid saveItems`)
  - GM member management: channel header menu `"Add Members"` (`role menuitem`) to add users to a group message (up to 7 others)
  - Status / availability indicators & profile popovers on DM header (`css #channelHeaderDescription`)
- **Keyboard shortcuts:**
  - `Cmd+Shift+K` / `Ctrl+Shift+K`: open Direct Messages modal
  - `Escape`: close DM modal
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`: can open DMs/GMs with users in shared teams (or server-wide depending on `RestrictDirectMessage` config).
  - `guest`: can initiate DMs/GMs only with users who share at least one channel/team per guest visibility rules; restricted users do not appear in DM search.

## Search

- **Routes:** `/<team>/channels/<channel>` (RHS search results), `/<team>/messages/<target>`
- **Selectors:**
  - Top global search button / input: `role button` `"Search"` (`testid searchBox`), search input `role textbox` `"Search messages"` (`testid searchBox` / `css #searchBox`)
  - Search hints & modifier popover: `role listbox` / `testid searchHints` (`from:`, `in:`, `on:`, `before:`, `after:`)
  - Search results RHS: `css #search-results-container` (`testid searchResultsContainer`), result items `testid search-item-container`, jump link `role link` `"Jump"`
  - Saved / Recent Mentions quick buttons in global header: `role button` `"Saved messages"` (`testid channelHeaderFlagButton`), `"Recent mentions"` (`testid channelHeaderMentionButton`)
- **Keyboard shortcuts:**
  - `Cmd+Shift+F` / `Ctrl+Shift+F` (or `Cmd+F` / `Ctrl+F` in channel view): focus search input
  - `Enter`: execute search; `Escape`: close search hints / clear focus
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`: search returns posts/files from channels the actor is a member of (plus joined DMs/GMs).
  - `guest`: search scope is strictly limited to the guest's assigned channels and permitted DMs/GMs; messages from unjoined public channels are never returned.

## User Profile and Settings

- **Routes:** `/<team>/channels/<channel>` (Settings modal), `/login`, `/signup_user_complete`
- **Selectors:**
  - Global header user avatar button: `role button` `"User's profile"` / `"<username> profile"` (`testid userProfileButton` / `css #userAccountMenuButton`)
  - Profile menu (`role menu`): `"Profile"`, `"Set a Custom Status"`, `"Online"` / `"Away"` / `"Do Not Disturb"` / `"Offline"`, `"Settings"`, `"Log Out"`
  - Settings modal (`role dialog` `"Settings"` / `"Profile"`, `testid userSettingsModal`):
    - Tabs (`role tab`): `"Notifications"`, `"Display"`, `"Sidebar"`, `"Advanced"`
    - Profile modal sections: Full Name, Username, Email, Profile Picture, Security / Password (`testid accountSettingsModal`)
    - Save / Cancel buttons: `role button` `"Save"`, `"Cancel"`, `"Close"`
- **Keyboard shortcuts:**
  - `Cmd+Shift+A` / `Ctrl+Shift+A`: open Settings modal
  - `Escape`: close Settings / Profile modal
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`: can edit own profile, status, notifications, display, and theme preferences (unless locked by server config such as SAML/LDAP/EnableUserCreation).
  - `guest`: can edit own display/notification/status preferences; profile fields and email/password editing follow the same auth-provider restrictions.

## File Upload and Attachments

- **Routes:** `/<team>/channels/<channel>`, `/<team>/messages/<target>`
- **Selectors:**
  - Composer attachment button: `role button` `"attachment"` / `"Attach files"` (`testid fileUploadButton`), hidden file input `css input[type="file"][data-testid="fileInput"]`
  - Pending upload preview card: `testid filePreview`, remove attachment button `role button` `"Remove"`
  - Posted attachment / image thumbnail / card: `testid fileAttachmentList`, `testid fileAttachment`, download button `role link` `"Download"` / `role button` `"Download"`
  - File preview modal: `role dialog` (`testid filePreviewModal`), close button `role button` `"Close"`
  - Channel Files RHS: `testid channelFilesRHS`
- **Keyboard shortcuts:**
  - `Cmd+U` / `Ctrl+U`: trigger file upload picker from composer
  - `ArrowLeft` / `ArrowRight` in file preview modal: navigate attachments; `Escape`: close preview
- **Actor-role expectations:**
  - `system_admin`, `team_admin`, `channel_admin`, `member`, `guest`: can upload, preview, and download attachments in channels where the actor can post, subject to `FileSettings.EnableFileAttachments` and `EnablePublicLink`.
  - When `EnableFileAttachments` is false, the attachment button is disabled/hidden for all roles.

## System Console

- **Routes:** `/admin_console`, `/admin_console/about/edition_and_license`, `/admin_console/site_config/localization`, `/admin_console/site_config/web_server`, `/admin_console/user_management/users`, `/admin_console/user_management/permissions`, `/admin_console/plugins/plugin_management`, `/admin_console/experimental/features`
- **Selectors:**
  - Admin sidebar navigation: `role navigation` (`testid adminSidebar` / `css .admin-sidebar`)
  - Admin console header & content: `css #app-content`, save bar `testid saveSetting` (`role button` `"Save"`), `"Test Live URL"` / `"Test Connection"` buttons (save changes before clicking Test buttons)
  - Users table (`user_management/users`): search `placeholder "Search users"`, user rows, role/action menus (`"Manage Roles"`, `"Deactivate"`, `"Reset Password"`)
  - Permissions (`user_management/permissions`): `"System Scheme"` (`testid system_scheme_link`), `"Edit Scheme"`, team override schemes
  - Plugins (`plugins/plugin_management`): plugin cards (`testid plugin-<id>`), `"Enable"` / `"Disable"` / `"Settings"` links
  - Feature flags / Experimental (`experimental/features`): toggle inputs & `"Save"` (`testid saveSetting`)
  - Error / confirmation banners: `role alert`, save button disabled/enabled state (`aria-disabled`)
- **Keyboard shortcuts:**
  - `Escape`: close confirmation dialogs in System Console
- **Actor-role expectations:**
  - `system_admin`: full access to all `/admin_console/*` routes, configuration saves, user/role management, plugin lifecycle, and feature flag settings (read-only settings env-locked by `MM_*` show disabled inputs).
  - `team_admin`, `channel_admin`, `member`, `guest`: have no access to System Console (navigating to `/admin_console` redirects back to channel view or shows permission error; `/api/v4/config` admin writes return `403 Forbidden`).

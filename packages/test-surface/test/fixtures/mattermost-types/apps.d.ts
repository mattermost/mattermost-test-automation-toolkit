import { type ProductScope } from './products';
export declare enum Permission {
    UserJoinedChannelNotification = "user_joined_channel_notification",
    ActAsBot = "act_as_bot",
    ActAsUser = "act_as_user",
    PermissionActAsAdmin = "act_as_admin",
    RemoteOAuth2 = "remote_oauth2",
    RemoteWebhooks = "remote_webhooks"
}
export declare enum Locations {
    PostMenu = "/post_menu",
    ChannelHeader = "/channel_header",
    Command = "/command",
    InPost = "/in_post"
}
export type AppManifest = {
    app_id: string;
    version?: string;
    homepage_url?: string;
    icon?: string;
    display_name: string;
    description?: string;
    requested_permissions?: Permission[];
    requested_locations?: Locations[];
};
export type AppModalState = {
    form: AppForm;
    call: AppCallRequest;
};
export type AppCommandFormMap = {
    [location: string]: AppForm;
};
export type BindingsInfo = {
    bindings: AppBinding[];
    forms: AppCommandFormMap;
};
export type AppsState = {
    main: BindingsInfo;
    rhs: BindingsInfo;
    pluginEnabled: boolean;
};
export type AppBinding = {
    app_id: string;
    location?: string;
    supported_product_ids?: ProductScope;
    icon?: string;
    label: string;
    hint?: string;
    description?: string;
    role_id?: string;
    depends_on_team?: boolean;
    depends_on_channel?: boolean;
    depends_on_user?: boolean;
    depends_on_post?: boolean;
    bindings?: AppBinding[];
    form?: AppForm;
    submit?: AppCall;
};
export declare function isAppBinding(obj: unknown): obj is AppBinding;
export type AppCallValues = {
    [name: string]: any;
};
export type AppCall = {
    path: string;
    expand?: AppExpand;
    state?: any;
};
export type AppCallRequest = AppCall & {
    context: AppContext;
    values?: AppCallValues;
    raw_command?: string;
    selected_field?: string;
    query?: string;
};
export type AppCallResponseType = string;
export type AppCallResponse<Res = unknown> = {
    type: AppCallResponseType;
    text?: string;
    data?: Res;
    navigate_to_url?: string;
    use_external_browser?: boolean;
    call?: AppCall;
    form?: AppForm;
    app_metadata?: AppMetadataForClient;
};
export type AppMetadataForClient = {
    bot_user_id: string;
    bot_username: string;
};
export type AppContext = {
    app_id: string;
    location?: string;
    acting_user_id?: string;
    user_id?: string;
    channel_id?: string;
    team_id?: string;
    post_id?: string;
    root_id?: string;
    props?: AppContextProps;
    user_agent?: string;
    track_as_submit?: boolean;
};
export type AppContextProps = {
    [name: string]: string;
};
export type AppExpandLevel = '' | 'none' | 'summary' | '+summary' | 'all' | '+all' | 'id';
export type AppExpand = {
    app?: AppExpandLevel;
    acting_user?: AppExpandLevel;
    acting_user_access_token?: AppExpandLevel;
    channel?: AppExpandLevel;
    config?: AppExpandLevel;
    mentioned?: AppExpandLevel;
    parent_post?: AppExpandLevel;
    post?: AppExpandLevel;
    root_post?: AppExpandLevel;
    team?: AppExpandLevel;
    user?: AppExpandLevel;
    locale?: AppExpandLevel;
};
export type AppForm = {
    title?: string;
    header?: string;
    footer?: string;
    icon?: string;
    submit_label?: string;
    submit_buttons?: string;
    cancel_button?: boolean;
    submit_on_cancel?: boolean;
    fields?: AppField[];
    source?: AppCall;
    submit?: AppCall;
    depends_on?: string[];
};
export type AppFormValue = string | AppSelectOption | AppSelectOption[] | boolean | null;
export type AppFormValues = {
    [name: string]: AppFormValue;
};
export type AppSelectOption = {
    label: string;
    value: string;
    icon_data?: string;
};
export declare function isAppSelectOption(v: unknown): v is AppSelectOption;
export type AppFieldType = string;
export type DateTimeConfig = {
    min_date?: string;
    max_date?: string;
    time_interval?: number;
    location_timezone?: string;
    manual_time_entry?: boolean;
    /** @deprecated Use manual_time_entry instead. Kept for backward compatibility. */
    allow_manual_time_entry?: boolean;
};
export type AppField = {
    name: string;
    type: AppFieldType;
    is_required?: boolean;
    readonly?: boolean;
    value?: AppFormValue;
    description?: string;
    label?: string;
    hint?: string;
    position?: number;
    modal_label?: string;
    refresh?: boolean;
    options?: AppSelectOption[];
    multiselect?: boolean;
    lookup?: AppCall;
    subtype?: string;
    min_length?: number;
    max_length?: number;
    datetime_config?: DateTimeConfig;
    /** @deprecated Use datetime_config.min_date instead. Kept for backward compatibility. */
    min_date?: string;
    /** @deprecated Use datetime_config.max_date instead. Kept for backward compatibility. */
    max_date?: string;
    /** @deprecated Use datetime_config.time_interval instead. Kept for backward compatibility. */
    time_interval?: number;
};
export type AutocompleteSuggestion = {
    suggestion: string;
    complete?: string;
    description?: string;
    hint?: string;
    iconData?: string;
};
export type AutocompleteSuggestionWithComplete = AutocompleteSuggestion & {
    complete: string;
};
export type AutocompleteElement = AppField;
export type AutocompleteStaticSelect = AutocompleteElement & {
    options: AppSelectOption[];
};
export type AutocompleteDynamicSelect = AutocompleteElement;
export type AutocompleteUserSelect = AutocompleteElement;
export type AutocompleteChannelSelect = AutocompleteElement;
export type FormResponseData = {
    errors?: {
        [field: string]: string;
    };
};
export type AppLookupResponse = {
    items: AppSelectOption[];
};

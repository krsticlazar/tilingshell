import { GObject } from '../gi/ext';

// Modified from https://github.com/material-shell/material-shell/blob/main/src/utils/gjs.ts
// Utility function to call `GObject.registerClass` with the given class.
export function registerGObjectClass<
    K,
    T extends { new (..._params: any[]): K },
>(target: T, metaInfo: GObject.MetaInfo<unknown, unknown, unknown> = {}) {
    // GType names are global to the GNOME Shell process and are never released.
    // Prefix all of them, so this extension can be loaded in the same session
    // as the upstream one
    metaInfo.GTypeName = `TilingShellCustom${metaInfo.GTypeName ?? target.name}`;

    // @ts-expect-error This is expected
    return GObject.registerClass<K, T>(metaInfo, target) as typeof target;
}

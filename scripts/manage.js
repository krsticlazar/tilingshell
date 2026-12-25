#!/usr/bin/env -S gjs -m
/*
 * Move settings from the original Tiling Shell to Tiling Shell Custom and
 * switch between the two extensions.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const USAGE = `Usage:
  manage.js migrate [--force]     copy the settings of the original extension
  manage.js use custom|original   enable one extension and disable the other one`;

const EXTENSIONS = {
    original: {
        uuid: 'tilingshell@ferrarodomenico.com',
        path: '/org/gnome/shell/extensions/tilingshell/',
    },
    custom: {
        uuid: 'tilingshell@lazarkrstic.com',
        path: '/org/gnome/shell/extensions/tilingshell-custom/',
        schemaId: 'org.gnome.shell.extensions.tilingshell-custom',
    },
};

const OVERRIDDEN_SETTINGS = 'overridden-settings';
// Not migrated: the custom build has its own defaults for these keys...
const CUSTOM_DEFAULTS = ['edge-tiling-mode', 'quarter-tiling-threshold'];
// ...and this one is not a preference. It holds the GNOME settings that the
// extension replaced and still has to give back when it is disabled.
const NOT_MIGRATED = [...CUSTOM_DEFAULTS, OVERRIDDEN_SETTINGS];

// org.gnome.Shell.Extensions states meaning that the extension is running
const RUNNING_STATES = [1, 7, 8]; // active, deactivating, activating
const DISABLE_TIMEOUT_MS = 10000;

function dconf(...args) {
    const proc = Gio.Subprocess.new(
        ['dconf', ...args],
        Gio.SubprocessFlags.STDOUT_PIPE,
    );
    const [, stdout] = proc.communicate_utf8(null, null);
    if (!proc.get_successful()) throw new Error(`dconf ${args[0]} failed`);
    return stdout.trim();
}

function extensionDir(uuid) {
    return [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()]
        .map((dir) =>
            GLib.build_filenamev([dir, 'gnome-shell', 'extensions', uuid]),
        )
        .find((dir) =>
            GLib.file_test(`${dir}/metadata.json`, GLib.FileTest.EXISTS),
        );
}

function requireInstalled({ uuid }) {
    const dir = extensionDir(uuid);
    if (!dir) throw new Error(`${uuid} is not installed`);
    return dir;
}

/** Returns undefined if GNOME Shell is not running or doesn't know the extension */
function extensionState(uuid) {
    let info;
    try {
        [info] = Gio.DBus.session
            .call_sync(
                'org.gnome.Shell',
                '/org/gnome/Shell',
                'org.gnome.Shell.Extensions',
                'GetExtensionInfo',
                new GLib.Variant('(s)', [uuid]),
                null,
                Gio.DBusCallFlags.NO_AUTO_START,
                -1,
                null,
            )
            .recursiveUnpack();
    } catch (e) {
        const notRunning =
            e.matches?.(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
            e.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER);
        if (!notRunning) throw e;
    }
    return info?.state;
}

function waitUntilStopped(uuid) {
    for (let waited = 0; waited < DISABLE_TIMEOUT_MS; waited += 100) {
        if (!RUNNING_STATES.includes(extensionState(uuid))) return;
        GLib.usleep(100 * 1000);
    }
    throw new Error(
        `${uuid} is still running. Both extensions were left disabled in the settings`,
    );
}

/**
 * While enabled, both extensions clear some GNOME settings (Super+Arrow
 * shortcuts and native edge tiling) and save the previous values in
 * 'overridden-settings'. They restore them when disabled, but not when the
 * session ends. If anything is left, give it back here. Otherwise the next
 * extension would save the cleared values as if they were the user's ones.
 */
function restoreOverriddenSettings() {
    const saved = new Map();
    for (const { path } of Object.values(EXTENSIONS)) {
        const value = dconf('read', path + OVERRIDDEN_SETTINGS);
        if (!value) continue;

        const json = GLib.Variant.parse(null, value, null, null).unpack();
        for (const [schemaId, keys] of Object.entries(JSON.parse(json))) {
            for (const [key, text] of Object.entries(keys)) {
                const old = GLib.Variant.parse(null, text, null, null);
                // skip the values written by the extensions, if there is a better one
                const isCleared = ['@as []', 'false'].includes(old.print(true));
                const id = `${schemaId} ${key}`;
                if (!saved.has(id) || !isCleared)
                    saved.set(id, { schemaId, key, old });
            }
        }
    }

    const source = Gio.SettingsSchemaSource.get_default();
    for (const { schemaId, key, old } of saved.values()) {
        const schema = source.lookup(schemaId, true);
        if (!schema?.has_key(key)) continue;

        new Gio.Settings({ settings_schema: schema }).set_value(key, old);
        print(`Restored ${schemaId} ${key} to ${old.print(false)}`);
    }
    Gio.Settings.sync();

    for (const { path } of Object.values(EXTENSIONS))
        dconf('reset', path + OVERRIDDEN_SETTINGS);
}

function use(name) {
    const target = EXTENSIONS[name];
    const other = EXTENSIONS[name === 'custom' ? 'original' : 'custom'];
    requireInstalled(target);

    const shell = new Gio.Settings({ schema_id: 'org.gnome.shell' });
    const enabled = shell.get_strv('enabled-extensions');
    if (enabled.includes(target.uuid) && !enabled.includes(other.uuid)) {
        print(`${target.uuid} is already the only one enabled`);
        return;
    }

    // Two steps, because the old extension must give back the GNOME settings
    // before the new one saves and replaces them
    const others = enabled.filter(
        (uuid) => uuid !== target.uuid && uuid !== other.uuid,
    );
    shell.set_strv('enabled-extensions', others);
    Gio.Settings.sync();
    waitUntilStopped(other.uuid);
    waitUntilStopped(target.uuid);
    restoreOverriddenSettings();

    shell.set_strv(
        'disabled-extensions',
        shell
            .get_strv('disabled-extensions')
            .filter((uuid) => uuid !== target.uuid),
    );
    shell.set_strv('enabled-extensions', [...others, target.uuid]);
    Gio.Settings.sync();

    print(`Enabled ${target.uuid}, disabled ${other.uuid}`);
    if (shell.get_boolean('disable-user-extensions'))
        print('Warning: user extensions are turned off in GNOME');
    print('Log out and log in again to complete the switch.');
}

function migrate(force) {
    const { path, schemaId } = EXTENSIONS.custom;
    const schemasDir = `${requireInstalled(EXTENSIONS.custom)}/schemas`;
    const schema = Gio.SettingsSchemaSource.new_from_directory(
        schemasDir,
        Gio.SettingsSchemaSource.get_default(),
        false,
    ).lookup(schemaId, true);
    const settings = new Gio.Settings({ settings_schema: schema });

    const dump = dconf('dump', EXTENSIONS.original.path);
    if (!dump) throw new Error('The original extension has no saved settings');
    if (dconf('dump', path) && !force) {
        throw new Error(
            'The custom extension already has settings. Use --force to replace them',
        );
    }

    const keyFile = new GLib.KeyFile();
    keyFile.load_from_data(
        dump,
        new TextEncoder().encode(dump).length,
        GLib.KeyFileFlags.NONE,
    );
    const [keys] = keyFile.get_keys('/');

    // apply all the changes at once
    settings.delay();
    schema
        .list_keys()
        .filter((key) => key !== OVERRIDDEN_SETTINGS)
        .forEach((key) => settings.reset(key));
    for (const key of keys) {
        if (NOT_MIGRATED.includes(key)) continue;
        if (!schema.has_key(key)) {
            print(`Skipped ${key}: unknown to the custom extension`);
            continue;
        }
        const schemaKey = schema.get_key(key);
        const value = GLib.Variant.parse(
            schemaKey.get_value_type(),
            keyFile.get_value('/', key),
            null,
            null,
        );
        if (!schemaKey.range_check(value)) {
            print(`Skipped ${key}: invalid value`);
            continue;
        }
        settings.set_value(key, value);
        print(`Migrated ${key}`);
    }
    settings.apply();
    Gio.Settings.sync();

    CUSTOM_DEFAULTS.forEach((key) =>
        print(`Using ${key} = ${settings.get_value(key).print(false)}`),
    );
}

try {
    const [command, argument] = ARGV;
    if (command === 'migrate' && [undefined, '--force'].includes(argument))
        migrate(argument === '--force');
    else if (command === 'use' && Object.hasOwn(EXTENSIONS, argument ?? ''))
        use(argument);
    else throw new Error(USAGE);
} catch (e) {
    printerr(e.message);
    System.exit(1);
}

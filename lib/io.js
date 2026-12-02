// SPDX-License-Identifier: MIT

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * Read a small text file without blocking the shell's main loop.
 * Returns null when the file does not exist.
 */
export function readTextFileAsync(path, cancellable = null) {
    return new Promise((resolve, reject) => {
        const file = Gio.File.new_for_path(path);
        file.load_contents_async(cancellable, (source, result) => {
            try {
                const [ok, contents] = source.load_contents_finish(result);
                resolve(ok ? new TextDecoder().decode(contents) : null);
            } catch (error) {
                if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    resolve(null);
                else
                    reject(error);
            }
        });
    });
}

/**
 * Resolve a symbolic link without blocking the shell's main loop.
 * Returns null when the link does not exist.
 */
export function readLinkAsync(path, cancellable = null) {
    return new Promise((resolve, reject) => {
        const file = Gio.File.new_for_path(path);
        file.query_info_async(
            'standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (source, result) => {
                try {
                    const info = source.query_info_finish(result);
                    resolve(info.get_symlink_target());
                } catch (error) {
                    if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                        resolve(null);
                    else
                        reject(error);
                }
            });
    });
}

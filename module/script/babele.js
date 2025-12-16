import {registerModuleSettings} from "./settings.js";
import {initWrapper} from "./wrapper.js";
import {HtmlUtils} from "./html-utils.js";
import {Converters} from "./converters.js";
import {TranslatedCompendium} from "./translated-compendium.js";
import {ExportTranslationsDialog} from "./export-translations-dialog.js";
import {OnDemandTranslateDialog} from "./on-demand-translate-dialog.js";
import {defaultMappings} from "./default-mappings.js"

/****************
 * HOOKS
 ***************/

Hooks.once('init', () => {
    let babele = new Babel();
    Babel.instance = babele;
    game["babele"] = babele;
    registerModuleSettings();
    initWrapper();
    Hooks.callAll('babele.init', babele);
});

Hooks.once('ready', async () => {

    await game.babele.init();

    await game.babele.shareTranslationFiles();
    await game.babele.shareGlobalMappingFiles();

    if (game.babele.isFullMode()) {
        game.packs.forEach(pack => {
            pack.initializeTree();
            game.babele.translateIndex(pack.index, pack.collection);
            game.babele.translatePackFolders(pack);
        });
    } else {
        await game.babele.shareLabels();
        await game.babele.shareTitleIndex();
        game.babele.applyLabels();
        game.babele.applyTitleIndex();

        game.packs.forEach(pack => {
            pack.initializeTree();
            game.babele.translateIndexTitles(pack.index, pack.collection);
            game.babele.translatePackFolders(pack);
        });
    }

    game.babele.translateSystemPackFolders();

    Hooks.callAll('babele.ready');
    await ui.compendium.render();
});

function addTranslateButton(app, html, data){
    const exportEnabled = game.settings.get('babele', 'showTranslateOption');
    if(exportEnabled && game.user.isGM && data.editable) {
        let title = game.i18n.localize("BABELE.TranslateActorHeadBtn");
        HtmlUtils.appendHeaderButton(html, title, ev => {
            game.babele.translateActor(app.actor);
        });
    }
}

Hooks.on('renderActorSheet', (app, html, data) => addTranslateButton(app, html[0], data));

Hooks.on('getHeaderControlsActorSheetV2', (sheet, controls) => {
    const exportEnabled = game.settings.get('babele', 'showTranslateOption');
    if(exportEnabled && game.user.isGM && sheet.isEditable) {
        let label = game.i18n.localize("BABELE.TranslateActorHeadBtn");
        controls.push({
            icon: 'fas fa-globe',
            label: label,
            onClick: () => game.babele.translateActor(sheet.actor),
        });
    }
});

Hooks.on('renderCompendium', (app, html, data) => {
    const exportEnabled = game.settings.get('babele', 'export');
    if(game.user.isGM && exportEnabled) {
        let title = game.i18n.localize("BABELE.CompendiumTranslations");
        HtmlUtils.appendHeaderButton(html, title, ev => {
            game.babele.exportTranslationsFile(app.collection)
        });
    }

    if (game.settings.get('babele', 'showOriginalName')) {
        html.querySelectorAll('.directory-list .entry-name, .directory-list .document-name').forEach((item) => {
            const entry = item.textContent?.length ? data.collection.index.find(i => i.name === item.textContent) : null;

            if (entry && entry.translated && entry.hasTranslation) {
                item.setAttribute('style', 'line-height: normal; padding-top: 10px;');
                item.innerHTML += `<div style="line-height: normal; font-size: 12px; color: gray;">${entry.originalName}</div>`;
            }
        });
    }
});

Hooks.on('importAdventure', () => {
    game.scenes.forEach(scene => {
        scene.tokens.forEach(token => {
            const actor = game.actors.get(token.actorId);
            if (actor && !token.delta.name) {
                token.update({ name: actor.prototypeToken.name });
            }
        });
    });
});

/**
 * Main facade class with init logic and on API for on demand translations based on loaded mapping files.
 */
export class Babel {

    static get PACK_FOLDER_TRANSLATION_NAME_SUFFIX() {
        return '_packs-folders';
    }

    static get SUPPORTED_PACKS() {
        return ['Adventure', 'Actor', 'Cards', 'Folder', 'Item', 'JournalEntry', 'Macro', 'Playlist', 'RollTable', 'Scene'];
    }

    static DEFAULT_MAPPINGS = defaultMappings;

    /**
     * Singleton implementation.
     *
     * @deprecated
     * @returns {Babel}
     */
    static get() {
        foundry.utils.logCompatibilityWarning('Babele.get is deprecated, use game.babele instead', {since: 3, until: 4});
        if (!Babel.instance) {
            Babel.instance = new Babel();
        }
        return Babel.instance;
    }

    constructor() {
        this.modules = [];
        this.converters = {};
        this.translations = [];
        this.systemTranslationsDir = null;
        this.initialized = false;
        this._packTranslationUrls = new Map();
        this._packTranslationsLoading = new Map();
        this._labels = null;
        this._titleIndex = null;
        this._globalMappingsLoaded = false;
        this.registerDefaultConverters();
    }

    /**
     * Register the default provided converters.
     */
    registerDefaultConverters() {
        this.registerConverters({
            "fromPack": Converters.fromPack(),
            "name": Converters.mappedField("name"),
            "nameCollection": Converters.fieldCollection("name"),
            "textCollection": Converters.fieldCollection("text"),
            "tableResults": Converters.tableResults(),
            "tableResultsCollection": Converters.tableResultsCollection(),
            "pages": Converters.pages(),
            "playlistSounds": Converters.playlistSounds(),
            "deckCards": Converters.deckCards(),
            "adventureItems": Converters.fromDefaultMapping("Item", "items"),
            "adventureActors": Converters.fromDefaultMapping("Actor", "actors"),
            "adventureCards": Converters.fromDefaultMapping("Cards", "card"),
            "adventureJournals": Converters.fromDefaultMapping("JournalEntry", "journals"),
            "adventurePlaylists": Converters.fromDefaultMapping("Playlist", "playlists"),
            "adventureMacros": Converters.fromDefaultMapping("Macro", "macros"),
            "adventureScenes": Converters.fromDefaultMapping("Scene", "scenes")
        })
    }

    /**
     *
     * @param module
     */
    register(module) {
        this.modules.push(module);
    }

    /**
     *
     * @param converters
     */
    registerConverters(converters) {
        this.converters = foundry.utils.mergeObject(this.converters, converters);
    }
    
    /**
     *
     * @param converters
     */
    registerMapping(mapping) {
        Babel.DEFAULT_MAPPINGS = foundry.utils.mergeObject(Babel.DEFAULT_MAPPINGS, mapping);
    }

    /**
     *
     * @param pack
     * @returns {boolean}
     */
    supported(pack) {
        return Babel.SUPPORTED_PACKS.includes(pack.type);
    }

    /**
     *
     * @param dir
     */
    setSystemTranslationsDir(dir) {
        this.systemTranslationsDir = dir;
    }

    /**
     * Initialize babele downloading the available translations files and instantiating the associated
     * translated compendium class.
     *
     * @returns {Promise<void>}
     */
    async init() {

        if(this.initialized) {
            return;
        }

        if (this.isFullMode()) {
            await this.initFull();
            this.initialized = true;
            Hooks.callAll('babele.dataLoaded');
            return;
        }

        this.packs = new foundry.utils.Collection();
        this.folders = game.data.folders;

        const files = await this.#getTranslationsFiles();
        this._packTranslationUrls = new Map();

        for (const metadata of game.data.packs) {
            if (!this.supported(metadata)) {
                continue;
            }

            const collection = this.getCollection(metadata);
            const collectionFileName = encodeURI(`${collection}.json`);
            const urls = files.filter(file => file.split('/').pop().split('\\').pop() === collectionFileName);

            if (urls.length) {
                this._packTranslationUrls.set(collection, urls);
            }
        }

        await this.ensureSpecialFolderTranslationsLoaded(files);

        this._labels = await this.loadLabels();
        this.applyLabels(this._labels);

        this._titleIndex = await this.loadTitleIndex();

        await this.loadGlobalMappings();

        this.initialized = true;
        Hooks.callAll('babele.dataLoaded');
    }

    isFullMode() {
        return (game.settings.get('babele', 'loadingMode') ?? 'full') === 'full';
    }

    async initFull() {
        this.packs = new foundry.utils.Collection();
        this.folders = game.data.folders;

        this.translations = await this.loadTranslations();

        const addTranslations = (metadata) => {
            const collection = this.getCollection(metadata);

            if (this.supported(metadata)) {
                let translation = this.translations.find(t => t.collection === collection);
                if(translation) {
                    this.packs.set(collection, new TranslatedCompendium(metadata, translation));
                    if(metadata.type === 'Adventure' && translation.entries) {
                        let entries = translation.entries;
                        Object.values(Array.isArray(entries) ? entries : entries || {}).forEach(adventure =>
                            this.packs.set(`${collection}-items`, new TranslatedCompendium({
                                type: 'Item'
                            }, {
                                mapping: translation.mapping ? translation.mapping['items'] ?? {} : {},
                                entries: adventure.items ?? {}
                            }))
                        );
                    }
                }
            }
        };

        for (const metadata of game.data.packs) {
            addTranslations(metadata);
        }

        if (this.folders) {
            const files = await this.#getTranslationsFiles();
            for (const file of files.filter((file) => file.endsWith(`${Babel.PACK_FOLDER_TRANSLATION_NAME_SUFFIX}.json`))) {
                addTranslations(this.#getSpecialPacksFoldersMetadata(file.split('/').pop().split('\\').pop()));
            }
        }
    }

    getCollection(metadata) {
        const collectionPrefix = metadata.packageType === "world" ? "world" : metadata.packageName;
        return `${collectionPrefix}.${metadata.name}`;
    }

    /**
     * Find and download the translation files for each compendium present on the world.
     * Verify the effective presence of each file using the FilePicker API.
     *
     * @returns {Promise<[]>}
     */
    async loadTranslations() {
        const files = await this.#getTranslationsFiles();

        if (files.length === 0) {
            console.log(`Babele | no compendium translation files found for ${game.settings.get('core', 'language')} language.`);

            return [];
        }

        const allTranslations = [];
        const loadTranslations = async (collection, urls) => {
            if (urls.length === 0) {
                console.log(`Babele | no translation file found for ${collection} pack`);
            } else {
                const [translations] = await Promise.all(
                    [Promise.all(urls.map((url) => fetch(url).then((r) => r.json()).catch(e => {
                    })))],
                );

                let translation;
                translations.forEach(t => {
                    if (t) {
                        if (translation) {
                            translation.label = t.label ?? translation.label;
                            if (t.entries) {
                                translation.entries = {...translation.entries, ...t.entries};
                            }
                            if (t.mapping) {
                                translation.mapping = {...translation.mapping, ...t.mapping};
                            }
                        } else {
                            translation = t;
                        }
                    }
                });

                if (translation) {
                    console.log(`Babele | translation for ${collection} pack successfully loaded`);
                    allTranslations.push(foundry.utils.mergeObject(translation, {collection: collection}));
                }
            }
        };

        for (const metadata of game.data.packs) {
            if (this.supported(metadata)) {
                const collection = this.getCollection(metadata);
                const collectionFileName = encodeURI(`${collection}.json`);
                const urls = files.filter(file => file.split('/').pop().split('\\').pop() === collectionFileName);

                await loadTranslations(collection, urls);
            }
        }

        // Handle specific files for pack folders
        for (const file of files.filter((file) => file.endsWith(`${Babel.PACK_FOLDER_TRANSLATION_NAME_SUFFIX}.json`))) {
            const fileName = file.split('/').pop();

            await loadTranslations(fileName.replace('.json', ''), [file]);
        }

        await this.loadGlobalMappings();

        return allTranslations;
    }

    async loadGlobalMappings() {
        if (this._globalMappingsLoaded) {
            return;
        }

        const mappingFiles = await this.#getMappingFiles();
        if (mappingFiles.length > 0) {
            console.log(`Babele | global mapping files found, defaults will be enriched/overwritten...`);

            const mappings = await Promise.all(mappingFiles.map(async (file) => {
                try {
                    const r = await fetch(file);
                    return await r.json();
                } catch (e) {
                    return null;
                }
            }));

            mappings.filter(Boolean).forEach((mapping) => this.registerMapping(mapping));
        }

        this._globalMappingsLoaded = true;
    }

    async ensureSpecialFolderTranslationsLoaded(files = null) {
        if (!this.folders) {
            return;
        }

        files = files ?? await this.#getTranslationsFiles();
        const folderFiles = files.filter((file) => file.endsWith(`${Babel.PACK_FOLDER_TRANSLATION_NAME_SUFFIX}.json`));

        for (const file of folderFiles) {
            const fileName = file.split('/').pop().split('\\').pop();
            const collection = fileName.replace('.json', '');
            if (this.packs.get(collection)?.translated) {
                continue;
            }

            const translation = await this.#loadTranslationFromUrls(collection, [file]);
            if (!translation) {
                continue;
            }

            const metadata = this.#getSpecialPacksFoldersMetadata(fileName);
            this.packs.set(collection, new TranslatedCompendium(metadata, translation));
            this.#upsertTranslation(foundry.utils.mergeObject(translation, {collection}));
        }
    }

    async ensurePackTranslationsLoaded(collection) {
        if (!collection) {
            return;
        }

        if (this.packs.get(collection)?.translated) {
            return;
        }

        const urls = this._packTranslationUrls.get(collection);
        if (!urls?.length) {
            return;
        }

        const pending = this._packTranslationsLoading.get(collection);
        if (pending) {
            await pending;
            return;
        }

        const loader = (async () => {
            const translation = await this.#loadTranslationFromUrls(collection, urls);
            if (!translation) {
                return;
            }

            const pack = game.packs.get(collection);
            const metadata = pack?.metadata ?? game.data.packs?.find((m) => this.getCollection(m) === collection);
            if (!metadata) {
                return;
            }

            this.packs.set(collection, new TranslatedCompendium(metadata, translation));
            this.#upsertTranslation(foundry.utils.mergeObject(translation, {collection}));

            if (metadata.type === 'Adventure' && translation.entries) {
                const entries = translation.entries;
                Object.values(Array.isArray(entries) ? entries : entries || {}).forEach((adventure) =>
                    this.packs.set(`${collection}-items`, new TranslatedCompendium({
                        type: 'Item'
                    }, {
                        mapping: translation.mapping ? translation.mapping['items'] ?? {} : {},
                        entries: adventure.items ?? {}
                    }))
                );
            }

            if (translation.reference) {
                const refs = Array.isArray(translation.reference) ? translation.reference : [translation.reference];
                for (const ref of refs) {
                    await this.ensurePackTranslationsLoaded(ref);
                }
            }

            if (pack) {
                this.translatePackFolders(pack);
            }
        })();

        this._packTranslationsLoading.set(collection, loader);
        try {
            await loader;
        } finally {
            this._packTranslationsLoading.delete(collection);
        }
    }

    async loadLabels() {
        if (this._labels) {
            return this._labels;
        }

        if (!game.user.hasPermission('FILES_BROWSE')) {
            this._labels = game.settings.get('babele', 'labels') ?? {};
            return this._labels;
        }

        const labels = {};
        const directories = this.#getTranslationDirectories();
        for (const dir of directories) {
            const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
            const url = `${base}/labels.json`;
            try {
                const r = await fetch(url);
                if (!r.ok) {
                    continue;
                }
                const json = await r.json();
                if (json && typeof json === 'object') {
                    Object.assign(labels, json);
                }
            } catch (e) {
            }
        }

        this._labels = labels;
        return labels;
    }

    applyLabels(labels = null) {
        if (labels == null && !game.user.hasPermission('FILES_BROWSE')) {
            labels = game.settings.get('babele', 'labels') ?? {};
        }
        labels = labels ?? this._labels;
        if (!labels) {
            return;
        }

        try {
            for (const metadata of game.data.packs ?? []) {
                const collection = this.getCollection(metadata);
                if (labels[collection]) {
                    metadata.label = labels[collection];
                }
            }
        } catch (e) {
        }

        try {
            game.packs.forEach((pack) => {
                if (labels[pack.collection]) {
                    pack.metadata.label = labels[pack.collection];
                }
            });
        } catch (e) {
        }
    }

    async loadTitleIndex() {
        if (this._titleIndex) {
            return this._titleIndex;
        }

        if (!game.user.hasPermission('FILES_BROWSE')) {
            this._titleIndex = game.settings.get('babele', 'titleIndex') ?? {};
            return this._titleIndex;
        }

        const index = {};
        const directories = this.#getTranslationDirectories();
        for (const dir of directories) {
            const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
            const url = `${base}/titles.json`;
            try {
                const r = await fetch(url);
                if (!r.ok) {
                    continue;
                }
                const json = await r.json();
                if (json && typeof json === 'object' && !Array.isArray(json)) {
                    for (const [collection, data] of Object.entries(json)) {
                        if (!data || typeof data !== 'object') {
                            continue;
                        }

                        if (!index[collection]) {
                            index[collection] = {titles: {}, folders: {}};
                        }

                        if (data.titles && typeof data.titles === 'object') {
                            Object.assign(index[collection].titles, data.titles);
                        }

                        if (data.folders && typeof data.folders === 'object') {
                            Object.assign(index[collection].folders, data.folders);
                        }
                    }
                }
            } catch (e) {
            }
        }

        this._titleIndex = index;
        return index;
    }

    applyTitleIndex(titleIndex = null) {
        if (titleIndex == null && !game.user.hasPermission('FILES_BROWSE')) {
            titleIndex = game.settings.get('babele', 'titleIndex') ?? {};
        }
        this._titleIndex = titleIndex ?? this._titleIndex ?? {};
    }

    translateIndexTitles(index, pack) {
        const titles = this._titleIndex?.[pack]?.titles;
        if (!titles || !index) {
            return index;
        }

        const applyEntry = (entry, keyFromIndex = null) => {
            if (!entry) {
                return;
            }

            const keyCandidates = [keyFromIndex, entry._id, entry.originalName, entry.name].filter((v) => typeof v === 'string' && v.length);
            let translatedName = null;
            for (const k of keyCandidates) {
                translatedName = titles[k];
                if (typeof translatedName === 'string' && translatedName.length) {
                    break;
                }
            }

            if (typeof translatedName !== 'string' || !translatedName.length) {
                return;
            }

            if (!entry.translated) {
                entry.originalName = entry.name;
            }

            entry.name = translatedName;
            entry.translated = true;
            entry.hasTranslation = true;
            entry.flags = foundry.utils.mergeObject(entry.flags ?? {}, {
                babele: {
                    translated: true,
                    hasTranslation: true,
                    originalName: entry.originalName
                }
            });
        };

        for (const raw of index) {
            if (Array.isArray(raw)) {
                applyEntry(raw[1], raw[0]);
            } else {
                applyEntry(raw);
            }
        }

        return index;
    }

    /**
     * Translates inplace and returns the compendium index.
     *
     * @param index the untranslated index
     * @param pack the pack name
     * @returns {*} the translated index
     */
    translateIndex(index, pack) {
        const lang = game.settings.get('core', 'language');
        const collator = new Intl.Collator(Intl.Collator.supportedLocalesOf([lang]).length > 0 ? lang : 'en');
        for (const entry of index){
            let translated = entry?.translated;
            if (translated) {
                foundry.utils.mergeObject(entry, this.translate(pack, entry, true), { inplace:true });
            } else {
                foundry.utils.mergeObject(entry, this.translate(pack, entry), { inplace:true });
            }
        }
        return index;
    }

    /**
     * Check if the compendium pack is translated (exists an associated translation file).
     *
     * @param pack compendium name (ex. dnd5e.classes)
     * @returns {boolean|*} true if the compendium is translated.
     */
    isTranslated(pack) {
        const tc = this.packs.get(pack);
        return tc && tc.translated;
    }

    /**
     * Translate the
     *
     * @param pack
     * @param data
     * @param translationsOnly
     * @returns {*}
     */
    translate(pack, data, translationsOnly) {
        const tc = this.packs.get(pack);
        if (!tc || !(tc.hasTranslation(data) || tc.mapping.isDynamic())) {
            return data;
        }
        return tc.translate(data, translationsOnly);
    }

    /**
     *
     * @param field
     * @param pack
     * @param data
     * @returns {*}
     */
    translateField(field, pack, data) {
        const tc = this.packs.get(pack);
        if (!tc) {
            return null;
        }
        if (!(tc.hasTranslation(data) || tc.mapping.isDynamic())) {
            return tc.extractField(field, data);
        }
        return tc.translateField(field, data);
    }

    /**
     *
     * @param pack
     * @param data
     * @returns {*}
     */
    extract(pack, data) {
        return this.packs.get(pack)?.extract(data);
    }

    /**
     *
     * @param pack
     * @param field
     * @param data
     * @returns {*}
     */
    extractField(pack, field, data) {
        return this.packs.get(pack)?.extractField(field, data);
    }

    /**
     *
     * @param pack
     */
    exportTranslationsFile(pack) {

        ExportTranslationsDialog.create(pack).then(async conf => {

            if (conf) {

                let file = {
                    label: pack.metadata.label,
                    entries: conf.format === 'legacy' ? [] : {}
                };

                let index = await pack.getIndex();
                Promise.all(index.map(entry => pack.getDocument(entry._id))).then(entities => {
                    entities.forEach((entity, idx) => {
                        const name = entity.getFlag("babele", "translated") ? entity.getFlag("babele", "originalName") : entity.name;
                        if (conf.format === 'legacy') {
                            let entry = foundry.utils.mergeObject({id: name}, this.extract(pack.collection, entity));
                            file.entries.push(entry);
                        } else {
                            file.entries[`${name}`] = this.extract(pack.collection, entity);
                        }
                    });

                    let dataStr = JSON.stringify(file, null, '\t');
                    let exportFileDefaultName = pack.collection + '.json';

                    var zip = new JSZip();
                    zip.file(exportFileDefaultName, dataStr);
                    zip.generateAsync({type: "blob"})
                        .then(content => {
                            saveAs(content, pack.collection + ".zip");
                        });
                });
            }
        });
    }

    /**
     *
     * @param actor
     */
    translateActor(actor) {
        let d = new OnDemandTranslateDialog(actor);
        d.render(true);
    }

    importCompendium(folderName, compendiumName) {
        let compendium = game.packs.find(p => p.collection === compendiumName);
        let folder = game.folders.entities.filter((f) => f.data.name === folderName)[0];
        if (compendium && folder) {
            compendium.getIndex().then(index => {
                index.forEach(entity => {
                    compendium.getEntity(entity._id)
                        .then(entity => {
                            console.log(entity.data);
                            if (!entity.data.hasTranslation) {
                                entity.constructor.create(
                                    foundry.utils.mergeObject(entity.data, {
                                        folder: folder.id
                                    }),
                                    {displaySheet: false}
                                ).then(
                                    e => {
                                        e.setFlag('world', 'name', entity.data.name);
                                        console.log(e);
                                    }
                                );
                            }
                        })
                        .catch(err => {
                            console.error(`Unable import entity... ${err}`);
                        });
                });
            });
        }
    }

    translatePackFolders(pack) {
        if (!pack?.folders?.size) {
            return;
        }

        const collection = pack.collection ?? pack.metadata?.id;
        const tcFolders = this.packs.get(collection)?.folders ?? this._titleIndex?.[collection]?.folders ?? [];

        pack.folders.forEach((folder) => folder.name = tcFolders[folder.name] ?? folder.name);
    }

    translateSystemPackFolders() {
        if (!game.data.folders?.length) {
            return;
        }

        const translations = {};

        this.packs
            .filter((pack) => pack.metadata.name === Babel.PACK_FOLDER_TRANSLATION_NAME_SUFFIX)
            .forEach((pack) => Object.assign(translations, pack.translations));

        game.collections.get('Folder').forEach((folder) => folder.name = translations[folder.name] ?? folder.name);
    }

    #upsertTranslation(translation) {
        const collection = translation?.collection;
        if (!collection) {
            return;
        }

        const idx = this.translations.findIndex((t) => t?.collection === collection);
        if (idx >= 0) {
            this.translations[idx] = translation;
        } else {
            this.translations.push(translation);
        }
    }

    async #loadTranslationFromUrls(collection, urls) {
        if (!urls?.length) {
            return null;
        }

        const loaded = await Promise.all(urls.map(async (url) => {
            try {
                const r = await fetch(url);
                return await r.json();
            } catch (e) {
                return null;
            }
        }));

        let translation = null;
        for (const t of loaded.filter(Boolean)) {
            if (!translation) {
                translation = t;
                continue;
            }

            translation.label = t.label ?? translation.label;

            if (t.entries) {
                if (Array.isArray(translation.entries) || Array.isArray(t.entries)) {
                    const a = Array.isArray(translation.entries) ? translation.entries : [];
                    const b = Array.isArray(t.entries) ? t.entries : [];
                    translation.entries = a.concat(b);
                } else {
                    translation.entries = {...(translation.entries ?? {}), ...(t.entries ?? {})};
                }
            }

            if (t.mapping) {
                translation.mapping = {...(translation.mapping ?? {}), ...(t.mapping ?? {})};
            }

            if (t.folders) {
                translation.folders = {...(translation.folders ?? {}), ...(t.folders ?? {})};
            }

            if (t.types) {
                const a = Array.isArray(translation.types) ? translation.types : [];
                const b = Array.isArray(t.types) ? t.types : [];
                translation.types = Array.from(new Set(a.concat(b)));
            }

            if (t.reference) {
                const a = translation.reference ? (Array.isArray(translation.reference) ? translation.reference : [translation.reference]) : [];
                const b = Array.isArray(t.reference) ? t.reference : [t.reference];
                translation.reference = Array.from(new Set(a.concat(b)));
            }
        }

        if (!translation) {
            return null;
        }

        return translation;
    }

    #getTranslationDirectories() {
        const lang = game.settings.get('core', 'language');
        const directory = game.settings.get('babele', 'directory');
        const directories = this.modules
            .filter(module => module.lang === lang)
            .map(module => `modules/${module.module}/${module.dir}`);

        if (directory && directory.trim && directory.trim()) {
            directories.push(`${directory}/${lang}`);
        }

        if (this.systemTranslationsDir) {
            directories.push(`systems/${game.system.id}/${this.systemTranslationsDir}/${lang}`);
        }

        return directories;
    }

    async shareTranslationFiles() {
        if (game.user.isGM) {
            let files = await game.babele.#getTranslationsFiles();
            game.settings.set('babele', 'translationFiles', files);
        }
    }

    async shareGlobalMappingFiles() {
        if (game.user.isGM) {
            let files = await game.babele.#getMappingFiles();
            game.settings.set('babele', 'mappingFiles', files);
        }
    }

    async shareLabels() {
        if (game.user.isGM) {
            const labels = await game.babele.loadLabels();
            game.settings.set('babele', 'labels', labels);
        }
    }

    async shareTitleIndex() {
        if (game.user.isGM) {
            const titleIndex = await game.babele.loadTitleIndex();
            game.settings.set('babele', 'titleIndex', titleIndex);
        }
    }

    _files = []

    _mappingFiles = []

    async #getTranslationsFiles() {

        if(this._files.length) {
            return this._files;
        }

        if (!game.user.hasPermission('FILES_BROWSE')) {
            return game.settings.get('babele', 'translationFiles');
        }

        const directories = this.#getTranslationDirectories();

        const files = [];

        for (let i = 0; i < directories.length; i++) {
            try {
                let result = await foundry.applications.apps.FilePicker.browse('data', directories[i]);
                result.files.forEach(file => files.push(file));
            } catch (err) {
                console.warn('Babele: ' + err);
            }
        }

        this._files = files;

        return files;
    }

    #getSpecialPacksFoldersMetadata(file) {
        const [packageName, name] = file.split('.');

        return {
            packageType: 'system',
            type: 'Folder',
            packageName,
            name,
        };
    }

    async #getMappingFiles() {

        if(this._mappingFiles.length) {
            return this._mappingFiles;
        }

        if (!game.user.hasPermission('FILES_BROWSE')) {
            return game.settings.get('babele', 'mappingFiles');
        }

        const directory = game.settings.get('babele', 'directory');
        const directories = this.modules
            .map(module => `modules/${module.module}/${module.dir}`);

        if (directory && directory.trim && directory.trim()) {
            directories.push(`${directory}`);
        }

        if (this.systemTranslationsDir) {
            directories.push(`systems/${game.system.id}/${this.systemTranslationsDir}`);
        }

        const files = [];
        for (let i = 0; i < directories.length; i++) {
            try {
                let result = await foundry.applications.apps.FilePicker.browse('data', directories[i]);
                result.files
                    .filter(file => file.endsWith('/mapping.json'))
                    .forEach(file => files.push(file));
            } catch (err) {
                console.warn('Babele: ' + err);
            }
        }

        this._mappingFiles = files;

        return files;
    }
}

window.Babele = Babel;

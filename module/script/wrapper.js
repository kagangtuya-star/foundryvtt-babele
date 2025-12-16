
/**
 * Since foundry 0.8.+, translations are directly applied replacing the default ClientDatabaseBackend _getDocuments implementation
 * with a code that merge the incoming data with the mapped translations using LibWrapper.
 */
export function initWrapper() {

    if(!game.modules.get('lib-wrapper')?.active && game.user.isGM) {
        ui.notifications.error(game.i18n.localize("BABELE.requireLibWrapperMessage"));
    }

    libWrapper.register('babele', 'CONFIG.DatabaseBackend._getDocuments', async function (wrapped, ...args) {
        if(!game.babele) {
            return wrapped(...args);
        }

        if(!game.babele.initialized) {
            await game.babele.init();
        }

        const documentClass = args[0], query = args[1].query, options = args[1].options, index = args[1].index, pack = args[1].pack, user = args[2];
        const isIndex = index ?? options?.index;
        const onDemand = !game.babele.isFullMode();
        if (onDemand && pack && !isIndex) {
            await game.babele.ensurePackTranslationsLoaded(pack);
        }

        const result = await wrapped(...args);
        if(!pack || !result) {
            return result;
        }

        if(isIndex) {
            if (game.babele.isTranslated(pack)) {
                return game.babele.translateIndex(result, pack);
            }
            return game.babele.translateIndexTitles(result, pack);
        }

        if (!game.babele.isTranslated(pack)) {
            return result;
        }

        return result.map(data => {
            return new documentClass(game.babele.translate(pack, data.toObject()), {pack});
        });
    }, 'WRAPPER');

    /**
     * Necessary to solve a problem caused by the replacement of the index, even if already present, after reading the document.
     */
    libWrapper.register('babele', 'CompendiumCollection.prototype.indexDocument', function (wrapped, ...args) {
        const id = args[0].id;
        const idx = this.index.get(id);
        wrapped(...args);
        this.index.set(id, foundry.utils.mergeObject(this.index.get(id), idx));
    }, 'WRAPPER');
}

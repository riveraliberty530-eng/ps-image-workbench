// Adobe Photoshop ExtendScript runtime, ECMAScript 3.
// Native mask capture and placement are adapted from this workspace owner's
// photoshop-mcp-2026-pro/src/image-edit-engine.jsx.
function pswbId(name) {
    return stringIDToTypeID(name);
}
function pswbChar(name) {
    return charIDToTypeID(name);
}
function pswbJson(value) {
    function quote(text) {
        return '"' + String(text).replace(/[\\"\x00-\x1f\u2028\u2029]/g, function (character) {
            if (character === '"') return '\\"';
            if (character === '\\') return '\\\\';
            return '\\u' + ('0000' + character.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
    }
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'string') return quote(value);
    if (typeof value === 'number') return isFinite(value) ? String(value) : 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    var entries = [], i;
    if (value instanceof Array) {
        for (i = 0; i < value.length; i++) entries.push(pswbJson(value[i]));
        return '[' + entries.join(',') + ']';
    }
    for (var key in value) if (value.hasOwnProperty(key) && typeof value[key] !== 'undefined') {
        entries.push(quote(key) + ':' + pswbJson(value[key]));
    }
    return '{' + entries.join(',') + '}';
}
function pswbError(code, message) {
    var error = new Error(message);
    error.code = code;
    throw error;
}
function pswbPx(value) {
    return UnitValue(value, 'px');
}
function pswbColor(values) {
    var color = new SolidColor();
    color.rgb.red = values[0];
    color.rgb.green = values[1];
    color.rgb.blue = values[2];
    return color;
}
function pswbDocumentInfo(doc) {
    var layer = doc.activeLayer;
    return { id: doc.id, name: doc.name, layerId: layer.id, layerName: layer.name, historyId: pswbHistory().id,
        width: doc.width.as('px'), height: doc.height.as('px') };
}
function pswbCanvas(doc) {
    return [doc.width.as('px'), doc.height.as('px'), doc.resolution, String(doc.mode), String(doc.bitsPerChannel)];
}
function pswbEditPrompt(text) {
    app.bringToFront();
    var win = new Window('dialog', '图像工作台 · 系统输入', undefined, {resizeable: true});
    win.orientation = 'column';
    win.alignChildren = ['fill', 'fill'];
    var input = win.add('edittext', undefined, text.replace(/\r\n?|\n/g, '\r\n'), {multiline: true, scrolling: true, wantReturn: true});
    input.preferredSize = [480, 210];
    var buttons = win.add('group');
    buttons.alignment = ['right', 'bottom'];
    buttons.add('button', undefined, '取消', {name: 'cancel'});
    var use = buttons.add('button', undefined, '填回面板', {name: 'ok'});
    use.onClick = function () {
        if (String(input.text).replace(/\r\n?/g, '\n').length > 6000) { alert('输入内容最多 6000 字。'); return; }
        win.close(1);
    };
    win.onResizing = win.onResize = function () { this.layout.resize(); };
    win.onShow = function () { input.active = true; };
    return win.show() === 1 ? String(input.text).replace(/\r\n?/g, '\n') : null;
}
function pswbSelection(doc) {
    try {
        var bounds = doc.selection.bounds;
        return [bounds[0].as('px'), bounds[1].as('px'), bounds[2].as('px'), bounds[3].as('px')];
    } catch (error) {
        return null;
    }
}
function pswbDocument(id) {
    if (id) {
        for (var i = 0; i < app.documents.length; i++) {
            if (app.documents[i].id === id) return app.documents[i];
        }
        pswbError('photoshop_source_closed', '先前取图的文档已关闭。请重新取图。');
    }
    if (!app.documents.length) pswbError('photoshop_no_document', '请先在 Photoshop 打开或新建图像。');
    return app.activeDocument;
}
function pswbHistory() {
    var reference = new ActionReference();
    reference.putEnumerated(pswbId('historyState'), pswbId('ordinal'), pswbId('targetEnum'));
    var descriptor = executeActionGet(reference);
    return {
        id: descriptor.getInteger(pswbId('ID')),
        index: descriptor.getInteger(pswbId('itemIndex')),
        count: descriptor.getInteger(pswbId('count'))
    };
}
function pswbCheckSource(doc, request) {
    if (request.canvas) {
        var actual = pswbCanvas(doc);
        for (var i = 0; i < actual.length; i++) {
            if (request.canvas[i] !== actual[i]) {
                pswbError('photoshop_canvas_changed', '原文档尺寸、模式或分辨率已改变。请重新取图。');
            }
        }
    }
    var current = pswbHistory();
    if (typeof request.historyId === 'number' && request.historyId !== current.id) {
        pswbError('photoshop_source_changed', '原文档在生成期间已改变。请重新取图。');
    }
    return current;
}
function pswbFindLayerPath(layers, id, prefix) {
    for (var i = 0; i < layers.length; i++) {
        var indices = prefix.concat([i]);
        if (layers[i].id === id) return indices;
        if (layers[i].typename === 'LayerSet') {
            var nested = pswbFindLayerPath(layers[i].layers, id, indices);
            if (nested) return nested;
        }
    }
    return null;
}
function pswbIsolate(copy, indices) {
    var layers = copy.layers;
    for (var level = 0; level < indices.length; level++) {
        for (var i = 0; i < layers.length; i++) {
            var visible = i === indices[level];
            if (layers[i].visible !== visible) layers[i].visible = visible;
        }
        if (level < indices.length - 1) layers = layers[indices[level]].layers;
    }
}
function pswbSavePng(doc, filename) {
    var options = new PNGSaveOptions();
    options.compression = 6;
    options.interlaced = false;
    doc.saveAs(new File(filename), options, true, Extension.LOWERCASE);
}
function pswbCloseTemporary(doc) {
    if (!doc) return;
    try { doc.close(SaveOptions.DONOTSAVECHANGES); } catch (error) {}
}
function pswbReportImportError(error, path) {
    var version = String(app.version).split('.');
    if (/\.webp$/i.test(path) && (+version[0] < 23 || (+version[0] === 23 && +version[1] < 2))) {
        pswbError('photoshop_webp', '此 Photoshop 无法读取该 WebP。请让接口返回 PNG 或 JPEG，或安装与当前版本匹配的 WebPShop。Photoshop 23.2 起原生支持 WebP。');
    }
    throw error;
}
function pswbOpenResult(request) {
    // imagePath is a private transport file. Duplicate it so the visible result
    // has no associated path and Photoshop asks where to save the first edit.
    var transport = null, result = null, info = null;
    try {
        try { transport = app.open(new File(request.imagePath)); }
        catch (openError) { pswbReportImportError(openError, request.imagePath); }
        result = transport.duplicate(request.name, false);
        info = pswbDocumentInfo(result);
        return { document: info };
    } finally {
        pswbCloseTemporary(transport);
        if (info) app.activeDocument = result;
        else pswbCloseTemporary(result);
    }
}
function pswbSelectLayer(id, add) {
    var ref = new ActionReference();
    ref.putIdentifier(pswbId('layer'), id);
    var descriptor = new ActionDescriptor();
    descriptor.putReference(pswbId('null'), ref);
    if (add) descriptor.putEnumerated(pswbId('selectionModifier'),pswbId('selectionModifierType'),pswbId('addToSelection'));
    descriptor.putBoolean(pswbId('makeVisible'), false);
    executeAction(pswbId('select'), descriptor, DialogModes.NO);
}
function pswbSplitInventory(layers, semantic) {
    // Ignore a hidden backup or an empty paint layer above a flattened picture.
    var visible = 0, editable = false, names = [];
    function visit(items) {
        for (var i = 0; i < items.length; i++) {
            var layer = items[i];
            if (!layer.visible) continue;
            if (layer.typename === 'LayerSet') { visit(layer.layers); continue; }
            var b = layer.bounds;
            if (b[2].as('px') <= b[0].as('px') || b[3].as('px') <= b[1].as('px')) continue;
            visible++;
            if (layer.kind !== LayerKind.NORMAL && !(semantic && layer.kind === LayerKind.SMARTOBJECT)) editable = true;
            if (names.length < 24) names.push(layer.name);
        }
    }
    visit(layers);
    return { layered: editable || visible > 1, visibleCount: visible, names: names };
}
function pswbOldRegionCopy(doc) {
    var layers = doc.layers;
    if (!/ · 分层副本(?:\.[^.]+)?$/.test(doc.name) || layers.length < 2 || layers[layers.length - 1].name !== '其余原图像素') return false;
    for (var i = 0; i < layers.length; i++) {
        if (layers[i].typename !== 'ArtLayer' || layers[i].kind !== LayerKind.NORMAL || pswbHasMask(layers[i].id)) return false;
    }
    return true;
}
function pswbOldSemanticCopy(doc) {
    var layers = doc.layers, count = layers.length;
    if (count < 3 || layers[count - 1].name !== '推测背景 · 移开元素后可见' ||
        layers[count - 2].name !== '其余原图像素') return false;
    for (var i = 0; i < count - 2; i++) {
        var layer = layers[i];
        if (layer.typename === 'ArtLayer' && layer.kind === LayerKind.NORMAL && pswbHasMask(layer.id)) return true;
        if (layer.typename === 'LayerSet') {
            for (var j = 0; j < layer.layers.length; j++) {
                var child = layer.layers[j];
                if (child.name === '原字形 · ' + layer.name && pswbHasMask(child.id)) return true;
            }
        }
    }
    return false;
}
function pswbLegacyRepairGroup(layer) {
    if (layer.typename !== 'LayerSet' || layer.layers.length !== 2) return false;
    var original = layer.layers[0], repair = layer.layers[1];
    return original.typename === 'ArtLayer' && original.kind === LayerKind.NORMAL &&
        original.name === (layer.name === '背景' ? '其余原图像素' : '原图可见部分') &&
        repair.typename === 'ArtLayer' && repair.kind === LayerKind.SMARTOBJECT &&
        repair.name === 'AI 重构 · ' + layer.name;
}
function pswbLegacyMovableCopy(doc) {
    var layers = doc.layers, bottom = layers[layers.length - 1];
    if (layers.length < 2) return false;
    if (bottom.name === '背景' && pswbLegacyRepairGroup(bottom)) return true;
    if (bottom.typename !== 'ArtLayer' || bottom.kind !== LayerKind.NORMAL || bottom.name !== '其余原图像素') return false;
    // Cutouts on transparent canvas do not have a generated background.
    // Require the exact foreground signature as well as the remainder name.
    for (var i = 0; i < layers.length - 1; i++) if (pswbLegacyRepairGroup(layers[i])) return true;
    return false;
}
function pswbCapture(doc, request) {
    if (request.expectedTarget && (doc.id !== request.expectedTarget.documentId ||
        doc.activeLayer.id !== request.expectedTarget.layerId)) {
        pswbError('photoshop_target_changed', '当前文档或图层已切换，请重新检查 Photoshop，确认目标后再提交。');
    }
    var sourceHistory = pswbCheckSource(doc, request);
    if (request.expectedTarget && typeof request.expectedTarget.historyId === 'number' &&
            sourceHistory.id !== request.expectedTarget.historyId) {
        pswbError('photoshop_target_changed', '取图前画布内容或选区已变更，请确认当前画面后重新提交。');
    }
    var canvas = pswbCanvas(doc);
    var bounds = request.bounds || [0, 0, canvas[0], canvas[1]];
    var layerId = null, indices = null;
    var copy = null, maskDoc = null;
    var cutoutLayerIds = request.forCutout ? pswbDistributionSelection(doc) : null;
    if (request.scope === 'selection' || request.scope === 'layerSelection') {
        var selected = pswbSelection(doc);
        if (!selected) pswbError('photoshop_no_selection', '请先在 Photoshop 中圈选要重绘的区域。');
        bounds = [Math.max(0, Math.floor(selected[0])), Math.max(0, Math.floor(selected[1])),
            Math.min(canvas[0], Math.ceil(selected[2])), Math.min(canvas[1], Math.ceil(selected[3]))];
    }
    if (bounds[0] < 0 || bounds[1] < 0 || bounds[2] > canvas[0] || bounds[3] > canvas[1] ||
        bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) {
        pswbError('photoshop_invalid_bounds', '取图边界无效或超出画布。');
    }
    if (request.scope === 'layer' || request.scope === 'layerSelection') {
        layerId = request.layerId || doc.activeLayer.id;
        indices = pswbFindLayerPath(doc.layers, layerId, []);
        if (!indices) pswbError('photoshop_layer_missing', '取图时选择的图层已经不存在。');
    }
    if (request.forSplit && request.splitMode !== 'regions' && request.splitMode !== 'rebuild') {
        var semantic = request.splitMode === 'semantic' || request.splitMode === 'layered';
        var inventory = pswbSplitInventory(indices ? [doc.activeLayer] : doc.layers, semantic);
        if (semantic && !indices && pswbLegacyMovableCopy(doc)) {
            inventory.layered = true;
            inventory.upgradeMovable = true;
        }
        if (inventory.layered && !(semantic && !indices && (pswbOldRegionCopy(doc) || pswbOldSemanticCopy(doc)))) return { documentId: doc.id, layerId: layerId, historyId: sourceHistory.id,
            canvas: canvas, bounds: bounds, nativeSplit: inventory };
    }
    try {
        if (request.scope === 'selection') {
            maskDoc = app.documents.add(doc.width, doc.height, doc.resolution, '__PSWB_MASK_' + request.id, NewDocumentMode.GRAYSCALE, DocumentFill.WHITE);
            var transferred = maskDoc.channels.add();
            // Save Selection can target another open document of the same dimensions.
            // No history step or temporary channel is needed in the user's document.
            app.activeDocument = doc;
            doc.selection.store(transferred);
            app.activeDocument = maskDoc;
            maskDoc.activeChannels = maskDoc.componentChannels;
            maskDoc.selection.selectAll();
            maskDoc.selection.fill(pswbColor([0, 0, 0]));
            maskDoc.selection.deselect();
            maskDoc.selection.load(transferred);
            maskDoc.selection.fill(pswbColor([255, 255, 255]));
            maskDoc.selection.deselect();
            transferred.remove();
            maskDoc.bitsPerChannel = BitsPerChannelType.EIGHT;
            pswbSavePng(maskDoc, request.maskPath);
            maskDoc.close(SaveOptions.DONOTSAVECHANGES);
            maskDoc = null;
            app.activeDocument = doc;
        }
        copy = doc.duplicate('__PSWB_INPUT_' + request.id, false);
        if (indices) pswbIsolate(copy, indices);
        copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        copy.selection.deselect();
        copy.crop([pswbPx(bounds[0]), pswbPx(bounds[1]), pswbPx(bounds[2]), pswbPx(bounds[3])]);
        if (copy.mode !== DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
        copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        copy.convertProfile('sRGB IEC61966-2.1', Intent.RELATIVECOLORIMETRIC, true, false);
        if (request.forSplit) {
            var width = bounds[2] - bounds[0], height = bounds[3] - bounds[1];
            var scale = Math.min(1, 4096 / Math.max(width, height), Math.sqrt(4000000 / (width * height)));
            if (scale < 1) copy.resizeImage(pswbPx(Math.max(1, Math.round(width * scale))),
                pswbPx(Math.max(1, Math.round(height * scale))), null, ResampleMethod.BICUBIC);
        }
        pswbSavePng(copy, request.inputPath);
        var receipt = { documentId: doc.id, layerId: layerId, historyId: sourceHistory.id, canvas: canvas, bounds: bounds };
        if (cutoutLayerIds) receipt.cutoutLayerIds=cutoutLayerIds;
        return receipt;
    } finally {
        pswbCloseTemporary(maskDoc);
        pswbCloseTemporary(copy);
        app.activeDocument = doc;
    }
}
function pswbSmartObjectInfo(layer) {
    var reference = new ActionReference();
    reference.putIdentifier(pswbId('layer'), layer.id);
    return executeActionGet(reference).getObjectValue(pswbId('smartObjectMore'));
}
function pswbSourceSize(layer) {
    var size = pswbSmartObjectInfo(layer).getObjectValue(pswbId('size'));
    return [size.getDouble(pswbId('width')), size.getDouble(pswbId('height'))];
}
function pswbFrame(layer) {
    var coordinates = pswbSmartObjectInfo(layer).getList(pswbId('transform')), xs = [], ys = [];
    for (var i = 0; i < 8; i += 2) {
        xs.push(coordinates.getDouble(i));
        ys.push(coordinates.getDouble(i + 1));
    }
    return [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)];
}
function pswbFitSize(source, width, height, fit, name) {
    var scaleX = width / source[0], scaleY = height / source[1];
    if (fit === 'reconstruction' && Math.max(scaleX, scaleY) / Math.min(scaleX, scaleY) > 1.035) {
        pswbError('photoshop_split_aspect', name + '的画幅为 ' + source[0] + '×' + source[1] +
            '，与原稿 ' + width + '×' + height + ' 不匹配，无法对齐。请使用支持原图比例编辑的模型。');
    }
    var scale = fit === 'cover' || fit === 'reconstruction' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
    if (!isFinite(scale) || scale <= 0) pswbError('photoshop_invalid_transform', 'Photoshop 无法定位这张生成图。');
    return [Math.max(1, Math.round(source[0] * scale)), Math.max(1, Math.round(source[1] * scale))];
}
function pswbSplitRepairPreview(request) {
    var image = null;
    try {
        try { image = app.open(new File(request.imagePath)); }
        catch (openError) { pswbReportImportError(openError, request.imagePath); }
        var width = request.width, height = request.height;
        var source = [image.width.as('px'), image.height.as('px')];
        var size = pswbFitSize(source, width, height, 'reconstruction', '线稿补片');
        if (image.mode !== DocumentMode.RGB) image.changeMode(ChangeMode.RGB);
        image.bitsPerChannel = BitsPerChannelType.EIGHT;
        image.convertProfile('sRGB IEC61966-2.1', Intent.RELATIVECOLORIMETRIC, true, false);
        if (size[0] !== source[0] || size[1] !== source[1]) {
            image.resizeImage(pswbPx(size[0]), pswbPx(size[1]), null, ResampleMethod.BICUBIC);
        }
        if (size[0] !== width || size[1] !== height) {
            var left = Math.floor((size[0] - width) / 2), top = Math.floor((size[1] - height) / 2);
            image.crop([pswbPx(left), pswbPx(top), pswbPx(left + width), pswbPx(top + height)]);
        }
        pswbSavePng(image, request.inputPath);
        return {width:width, height:height};
    } finally { pswbCloseTemporary(image); }
}
function pswbPlace(doc, group, imagePath, target, name, fit) {
    doc.activeLayer = group;
    var descriptor = new ActionDescriptor();
    descriptor.putPath(pswbId('null'), new File(imagePath));
    try { executeAction(pswbId('placeEvent'), descriptor, DialogModes.NO); }
    catch (placeError) { pswbReportImportError(placeError, imagePath); }
    var placed = doc.activeLayer;
    if (placed.parent.typename !== 'LayerSet' || placed.parent.id !== group.id) {
        placed.move(group, ElementPlacement.INSIDE);
    }
    placed.name = name;
    var current = pswbFrame(placed), source = pswbSourceSize(placed);
    var width = target[2] - target[0], height = target[3] - target[1];
    var size = fit === 'exact' ? [width,height] : pswbFitSize(source, width, height, fit, name);
    // Photoshop may shrink the image on import and round that frame differently between versions.
    // Work from the embedded dimensions, then align the fitted edges to the document pixel grid.
    var fittedWidth = size[0], fittedHeight = size[1];
    var placedWidth = current[2] - current[0], placedHeight = current[3] - current[1];
    if (placedWidth !== fittedWidth || placedHeight !== fittedHeight) {
        placed.resize(100 * fittedWidth / placedWidth, 100 * fittedHeight / placedHeight, AnchorPosition.TOPLEFT);
        current = pswbFrame(placed);
    }
    var left = Math.round(target[0] + (width - fittedWidth) / 2);
    var top = Math.round(target[1] + (height - fittedHeight) / 2);
    placed.translate(pswbPx(left - current[0]), pswbPx(top - current[1]));
    return placed;
}
function pswbAddSelectionMask() {
    var descriptor = new ActionDescriptor();
    var reference = new ActionReference();
    descriptor.putClass(pswbChar('Nw  '), pswbChar('Chnl'));
    reference.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Msk '));
    descriptor.putReference(pswbChar('At  '), reference);
    descriptor.putEnumerated(pswbChar('Usng'), pswbChar('UsrM'), pswbChar('RvlS'));
    executeAction(pswbChar('Mk  '), descriptor, DialogModes.NO);
}
function pswbApply(doc, request) {
    var backup = null, maskSource = null;
    try {
        if (pswbSelection(doc)) {
            backup = doc.channels.add();
            backup.name = '__PSWB_PREVIOUS_SELECTION_' + request.id;
            doc.selection.store(backup);
        }
        doc.activeChannels = doc.componentChannels;
        doc.selection.deselect();
        var group = doc.layerSets.add();
        group.name = request.name;
        var placed = pswbPlace(doc, group, request.imagePath, request.bounds, request.name, request.fit);
        if (request.maskPath) {
            maskSource = app.open(new File(request.maskPath));
            if (maskSource.width.as('px') !== doc.width.as('px') || maskSource.height.as('px') !== doc.height.as('px')) {
                pswbError('photoshop_mask_size', '保存的选区蒙版尺寸与画布不一致。');
            }
            var maskChannel = maskSource.channels[0].duplicate(doc);
            app.activeDocument = doc;
            doc.activeChannels = doc.componentChannels;
            doc.selection.load(maskChannel);
            maskChannel.remove();
            pswbSelectLayer(placed.id);
            pswbAddSelectionMask();
        }
        doc.selection.deselect();
        doc.activeChannels = doc.componentChannels;
        if (request.opacity !== undefined && request.opacity !== 100) placed.opacity = request.opacity;
        return { documentId: doc.id, groupId: group.id, layerId: placed.id, exactSelectionMask: !!request.maskPath };
    } finally {
        pswbCloseTemporary(maskSource);
        app.activeDocument = doc;
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
    }
}
function pswbPartTarget(bounds, box) {
    var width = bounds[2] - bounds[0], height = bounds[3] - bounds[1];
    return [
        bounds[0] + box[0] * width,
        bounds[1] + box[1] * height,
        bounds[0] + Math.min(1, box[0] + box[2]) * width,
        bounds[1] + Math.min(1, box[1] + box[3]) * height
    ];
}
function pswbRegionPoints(bounds, part) {
    var points = [], i;
    if (part.polygon) {
        for (i = 0; i < part.polygon.length; i++) points.push([
            bounds[0] + part.polygon[i][0] * (bounds[2] - bounds[0]),
            bounds[1] + part.polygon[i][1] * (bounds[3] - bounds[1])
        ]);
        return points;
    }
    var b = pswbPartTarget(bounds, part.box);
    return [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
}
function pswbHasSelectedPixels(doc) {
    // Intersect the current selection with the active layer's transparency.
    var descriptor = new ActionDescriptor();
    var selection = new ActionReference(), transparency = new ActionReference();
    selection.putProperty(pswbChar('Chnl'), pswbChar('fsel'));
    transparency.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Trsp'));
    descriptor.putReference(pswbChar('null'), transparency);
    descriptor.putReference(pswbChar('With'), selection);
    executeAction(pswbChar('Intr'), descriptor, DialogModes.NO);
    return !!pswbSelection(doc);
}
function pswbLoadElementMask(doc, file) {
    var transport = null;
    try {
        transport = app.open(new File(file));
        if (transport.width.as('px') !== doc.width.as('px') || transport.height.as('px') !== doc.height.as('px')) {
            transport.resizeImage(doc.width, doc.height, null, ResampleMethod.NEARESTNEIGHBOR);
        }
        var channel = transport.channels[0].duplicate(doc);
        app.activeDocument = doc;
        doc.activeChannels = doc.componentChannels;
        doc.selection.load(channel);
        channel.remove();
        doc.activeChannels = doc.componentChannels;
    } finally {
        pswbCloseTemporary(transport);
        app.activeDocument = doc;
    }
}
function pswbFontKey(value) {
    return String(value || '').toLowerCase().replace(/[\s_-]+/g, '');
}
function pswbFontTraits(font) {
    var style = String(font.style || '') + ' ' + String(font.postScriptName || '');
    var bold = /bold|heavy|black|demi|粗|太字/i.test(style);
    var italic = /italic|oblique|kursiv|斜/i.test(style);
    return (bold ? 2 : 0) + (italic ? 1 : 0);
}
function pswbTextFont(fonts, part) {
    var latin = /^[\u0020-\u00ff\r\n]+$/.test(part.text) && /[A-Za-z]/.test(part.text);
    var requested = part.fontFamily, style = part.fontStyle || part.inferredWeight || 'regular';
    var trait = (/bold/.test(style) ? 2 : 0) + (/italic/.test(style) ? 1 : 0);
    function byName(name) {
        try { return fonts.getByName(name); } catch (notInstalled) { return null; }
    }
    var family = pswbFontKey(requested), direct = requested ? byName(requested) : null;
    if (direct) {
        // A full PostScript face already carries weight/slant; a family alone does not.
        if (pswbFontTraits(direct) === trait || (!part.fontStyle && family !== pswbFontKey(direct.family))) return direct;
        family = pswbFontKey(direct.family);
    }
    var arialFaces = ['ArialMT','Arial-ItalicMT','Arial-BoldMT','Arial-BoldItalicMT'];
    if (family === 'arial' || (!requested && latin)) {
        var arial = byName(arialFaces[trait]);
        if (arial) return arial;
    }
    if (requested) {
        var best = direct, bestScore = -1;
        for (var i = 0; i < fonts.length; i++) {
            var font = fonts[i];
            if (pswbFontKey(font.family) !== family && pswbFontKey(font.postScriptName) !== family &&
                pswbFontKey(font.name) !== family) continue;
            var traits = pswbFontTraits(font);
            if (traits === trait) return font;
            var score = ((traits & 2) === (trait & 2) ? 2 : 0) + ((traits & 1) === (trait & 1) ? 1 : 0);
            if (score > bestScore) { best = font; bestScore = score; }
        }
        if (best) return best;
    }
    return latin ? byName(arialFaces[trait]) || byName('ArialMT') : null;
}
function pswbReplacementText(group, part, bounds, doc, glyph) {
    var target = pswbPartTarget(bounds, part.box);
    var ink = glyph.bounds;
    var measured = [ink[0].as('px'), ink[1].as('px'), ink[2].as('px'), ink[3].as('px')];
    // Align to the captured ink. Substantially clipped lines can have a much
    // smaller visible extent than the whole text the model transcribed.
    var widthRatio = (measured[2] - measured[0]) / (target[2] - target[0]);
    var heightRatio = (measured[3] - measured[1]) / (target[3] - target[1]);
    if (widthRatio >= 0.8 && widthRatio <= 1.2 && heightRatio >= 0.8 && heightRatio <= 1.2) target = measured;
    var width = target[2] - target[0], height = target[3] - target[1];
    var layer = group.artLayers.add();
    try {
        layer.kind = LayerKind.TEXT;
        var item = layer.textItem, lines = part.text.split('\r').length;
        item.kind = TextType.POINTTEXT;
        item.position = [pswbPx(target[0]), pswbPx(target[1] + height / lines)];
        item.size = UnitValue(Math.max(1, Math.min(1296, height * 72 / doc.resolution / lines)), 'pt');
        var chosenFont = pswbTextFont(app.fonts, part);
        if (chosenFont) item.font = chosenFont.postScriptName;
        item.color = pswbColor(part.color);
        item.contents = part.text;
        var frame = layer.bounds, actualHeight = frame[3].as('px') - frame[1].as('px');
        if (actualHeight > 0) item.size = UnitValue(Math.min(1296, Math.max(1, item.size.as('pt') * height / actualHeight)), 'pt');
        frame = layer.bounds;
        var actualWidth = frame[2].as('px') - frame[0].as('px');
        if (actualWidth > 0) item.horizontalScale = Math.max(30, Math.min(400, 100 * width / actualWidth));
        frame = layer.bounds;
        layer.translate(pswbPx(target[0] - frame[0].as('px')), pswbPx(target[1] - frame[1].as('px')));
        layer.name = '可修改文字 · ' + part.name;
        layer.visible = false;
        return layer;
    } catch (unavailable) {
        layer.remove();
        return false;
    }
}
function pswbOpaqueStencil(doc, layer) {
    // A downsampled preview can round nearly opaque document pixels to 255.
    // Limit repairs beneath translucent originals to fully opaque native pixels.
    pswbSelectLayer(layer.id);
    var desc = new ActionDescriptor(), selection = new ActionReference(), transparency = new ActionReference();
    selection.putProperty(pswbChar('Chnl'), pswbChar('fsel'));
    transparency.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Trsp'));
    desc.putReference(pswbChar('null'), selection);
    desc.putReference(pswbChar('T   '), transparency);
    executeAction(pswbChar('setd'), desc, DialogModes.NO);
    var stencil = doc.channels.add();
    doc.selection.store(stencil);
    doc.selection.deselect();
    doc.activeChannels = [stencil];
    var threshold = new ActionDescriptor();
    threshold.putInteger(pswbChar('Lvl '), 255);
    executeAction(pswbChar('Thrs'), threshold, DialogModes.NO);
    doc.activeChannels = doc.componentChannels;
    return stencil;
}
function pswbAddReconstruction(doc, original, title, path, mask, stencil) {
    var group = doc.layerSets.add();
    group.move(original, ElementPlacement.PLACEBEFORE);
    group.name = title;
    original.move(group, ElementPlacement.INSIDE);
    var placed = pswbPlace(doc, group, path, [0, 0, doc.width.as('px'), doc.height.as('px')],
        'AI 重构 · ' + title, 'reconstruction');
    placed.move(original, ElementPlacement.PLACEAFTER);
    pswbLoadElementMask(doc, mask);
    if (stencil) doc.selection.load(stencil, SelectionType.INTERSECT);
    pswbSelectLayer(placed.id);
    pswbAddSelectionMask();
    doc.selection.deselect();
    return group;
}
function pswbEmbedUnit(doc, layer, name) {
    // Auto-select on the canvas must move the visible pixels and reconstruction
    // together, even when Photoshop's Move tool is set to select single layers.
    pswbSelectLayer(layer.id);
    executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
    var embedded = doc.activeLayer;
    embedded.name = name;
    return embedded;
}
function pswbObjectStack(copy, parts, units) {
    var ids = [], names = [], attachedCount = 0, children = [], i, j;
    for (i = 0; i < parts.length; i++) children[i] = [];
    for (i = 0; i < parts.length; i++) {
        var parent = parts[i].parentIndex;
        if (typeof parent === 'number' && parent === Math.floor(parent) && parent >= 0 && parent < i) {
            children[parent].push(i);
        }
    }
    for (i = parts.length - 1; i >= 0; i--) {
        var layer = units[i], part = parts[i];
        if (children[i].length) {
            if (layer.typename !== 'LayerSet') {
                var group = copy.layerSets.add();
                group.move(layer, ElementPlacement.PLACEBEFORE);
                layer.move(group, ElementPlacement.INSIDE);
                layer = group;
            }
            // Paint the attachments in original back-to-front order above the
            // carrier. Each remains individually editable inside the smart object.
            for (j = 0; j < children[i].length; j++) {
                var childIndex = children[i][j];
                units[childIndex].move(layer.layers[0], ElementPlacement.PLACEBEFORE);
                units[childIndex] = null;
                attachedCount++;
            }
        }
        if (part.kind !== 'text' || !part.text) layer = pswbEmbedUnit(copy, layer, part.name);
        units[i] = layer;
    }
    for (i = 0; i < units.length; i++) if (units[i]) {
        ids.push(units[i].id);
        names.push(parts[i].name);
    }
    return {ids:ids, names:names, attachedCount:attachedCount};
}
function pswbLockBackground(doc, layer) {
    var visible = layer.visible;
    if (layer.typename === 'LayerSet') {
        if (!visible) layer.visible = true;
        pswbSelectLayer(layer.id);
        layer = layer.merge();
    }
    layer.name = '背景';
    layer.visible = visible;
    layer.allLocked = true;
}
function pswbLinkType(group, glyph, type) {
    // Linking in an existing PSD can reveal a previously hidden text layer.
    // Preserve both display modes, including a user-hidden parent group.
    var groupVisible = group.visible, showGlyph = glyph.visible, showType = type.visible;
    glyph.link(type);
    if (type.visible !== showType) type.visible = showType;
    if (glyph.visible !== showGlyph) glyph.visible = showGlyph;
    if (group.visible !== groupVisible) group.visible = groupVisible;
}
function pswbUpgradeMovable(copy) {
    // Work on an ordinary native duplicate. Keep the user's current placement
    // and visibility, and only package the recognized pairs made by 0.5.2/3.
    var prior = [], i, layer;
    for (i = 0; i < copy.layers.length; i++) prior.push(copy.layers[i]);
    for (i = 0; i < prior.length - 1; i++) {
        layer = prior[i];
        if (pswbLegacyRepairGroup(layer)) {
            var visible = layer.visible, title = layer.name;
            if (!visible) layer.visible = true;
            layer = pswbEmbedUnit(copy, layer, title);
            layer.visible = visible;
        } else if (layer.typename === 'LayerSet' && layer.layers.length === 2) {
            var type = layer.layers[0], glyph = layer.layers[1];
            if (type.kind === LayerKind.TEXT && type.name === '可修改文字 · ' + layer.name &&
                glyph.name === '原字形 · ' + layer.name && !glyph.linkedLayers.length) pswbLinkType(layer, glyph, type);
        }
    }
    pswbLockBackground(copy, prior[prior.length - 1]);
    pswbSelectLayer(copy.layers[0].id);
}
function pswbSemanticLayers(copy, base, request, opaqueBackground) {
    var units = [], editableTextCount = 0, stencil = null;
    var anyRepair = !!request.backdropMask;
    for (var k = 0; k < request.parts.length; k++) if (request.parts[k].repairMask) anyRepair = true;
    if (anyRepair && !opaqueBackground && !request.fullSizePreview) stencil = pswbOpaqueStencil(copy, base);
    for (var i = request.parts.length - 1; i >= 0; i--) {
        var part = request.parts[i];
        pswbSelectLayer(base.id);
        pswbLoadElementMask(copy, part.maskPath);
        // Layer via Copy keeps native pixels at their actual coordinates and
        // leaves only the element on this layer, even when editing the PSB.
        executeAction(pswbChar('CpTL'), undefined, DialogModes.NO);
        var layer = copy.activeLayer;
        copy.selection.deselect();
        layer.name = part.name;
        var moveUnit = layer;
        if (part.kind === 'text' && part.text) {
            var group = copy.layerSets.add();
            group.move(layer, ElementPlacement.PLACEBEFORE);
            group.name = part.name;
            layer.move(group, ElementPlacement.INSIDE);
            layer.name = '原字形 · ' + part.name;
            var replacement = pswbReplacementText(group, part, request.bounds, copy, layer);
            if (replacement) {
                pswbLinkType(group, layer, replacement);
                editableTextCount++;
            }
            moveUnit = group;
        } else if (part.repairMask) {
            moveUnit = pswbAddReconstruction(copy, layer, part.name, part.repairPath, part.repairMask, stencil);
            layer.name = '原图可见部分';
        }
        units[i] = moveUnit;
    }
    var stack = pswbObjectStack(copy, request.parts, units);
    if (request.remainder) {
        pswbLoadElementMask(copy, request.remainder);
        pswbSelectLayer(base.id);
        pswbAddSelectionMask();
        copy.selection.deselect();
    } else base.visible = false;
    if (request.backdropMask) base = pswbAddReconstruction(copy, base, '背景', request.backdrop, request.backdropMask, stencil);
    if (request.remainder || request.backdropMask) pswbLockBackground(copy, base);
    else base.remove();
    if (stencil) stencil.remove();
    copy.activeChannels = copy.componentChannels;
    pswbSelectLayer(stack.ids[stack.ids.length - 1]);
    return {documentId:copy.id, documentName:copy.name, mode:request.mode, layerIds:stack.ids,
        names:stack.names, attachedCount:stack.attachedCount, elementCount:request.parts.length, editableTextCount:editableTextCount};
}
function pswbTypeGradient(style) {
    var grad = pswbGradientStops({startColor:style.from,endColor:style.to,endOpacity:100,stops:style.stops});
    var fill = new ActionDescriptor();
    fill.putBoolean(pswbChar('enab'), true);
    fill.putEnumerated(pswbChar('Md  '), pswbChar('BlnM'), pswbChar('Nrml'));
    fill.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), 100);
    fill.putObject(pswbChar('Grad'), pswbChar('Grdn'), grad);
    fill.putUnitDouble(pswbChar('Angl'), pswbChar('#Ang'), style.angle);
    fill.putEnumerated(pswbChar('Type'), pswbChar('GrdT'), pswbChar('Lnr '));
    fill.putBoolean(pswbChar('Algn'), true);
    fill.putUnitDouble(pswbChar('Scl '), pswbChar('#Prc'), 100);
    var effects = new ActionDescriptor(), ref = new ActionReference(), set = new ActionDescriptor();
    effects.putObject(pswbChar('GrFl'), pswbChar('GrFl'), fill);
    ref.putProperty(pswbChar('Prpr'), pswbChar('Lefx'));
    ref.putEnumerated(pswbChar('Lyr '), pswbChar('Ordn'), pswbChar('Trgt'));
    set.putReference(pswbChar('null'),ref);
    set.putObject(pswbChar('T   '),pswbChar('Lefx'),effects);
    executeAction(pswbChar('setd'),set,DialogModes.NO);
}
function pswbLayeredType(doc,group,part,target) {
    var layer=group.artLayers.add();
    layer.kind=LayerKind.TEXT;
    var item=layer.textItem;
    item.kind=TextType.POINTTEXT;
    item.contents=part.text;
    var font=pswbTextFont(app.fonts,part);
    if (!font) font=pswbTextFont(app.fonts,{text:part.text,fontFamily:'MicrosoftYaHei',fontStyle:part.fontStyle});
    if (font) item.font=font.postScriptName;
    var traits=font ? pswbFontTraits(font) : 0;
    if (/italic/.test(part.fontStyle) && !(traits & 1)) item.fauxItalic=true;
    if (/bold/.test(part.fontStyle) && !(traits & 2)) item.fauxBold=true;
    item.antiAliasMethod=AntiAlias.SMOOTH;
    item.color=pswbColor(part.color);
    item.size=UnitValue(Math.max(1,Math.min(1296,part.fontSize*doc.height.as('px')*72/doc.resolution)),'pt');
    item.position=[pswbPx(target[0]),pswbPx(target[3])];
    var width=target[2]-target[0], height=target[3]-target[1], angle=part.angle;
    var b=pswbSafeBounds(layer);
    // Fit the ink before rotating; for near-vertical lines, height is the line length.
    var rad=angle*Math.PI/180, cos=Math.abs(Math.cos(rad)), sin=Math.abs(Math.sin(rad));
    var lineWidth=cos>=sin ? width/Math.max(cos,0.01) : height/Math.max(sin,0.01);
    var inkHeight=cos>=sin ? (height-lineWidth*sin)/Math.max(cos,0.01) : (width-lineWidth*cos)/Math.max(sin,0.01);
    if (inkHeight<1) inkHeight=Math.min(width,height,part.fontSize*doc.height.as('px'));
    item.horizontalScale=Math.max(10,Math.min(1000,100*lineWidth/Math.max(1,b[2]-b[0])));
    item.verticalScale=Math.max(10,Math.min(1000,100*inkHeight/Math.max(1,b[3]-b[1])));
    if (angle) layer.rotate(angle,AnchorPosition.MIDDLECENTER);
    b=pswbSafeBounds(layer);
    layer.translate(pswbPx(target[0]-b[0]),pswbPx(target[1]-b[1]));
    layer.name=part.name;
    if (part.gradient) { doc.activeLayer=layer; pswbTypeGradient(part.gradient); }
    return layer;
}
function pswbLayeredInsert(doc,group,part,bounds) {
    if (part.kind==='background') {
        var box=part.contentBox, target=bounds, cropped=box && (box[0] || box[1] || box[2]!==1 || box[3]!==1);
        if (cropped) {
            var width=(bounds[2]-bounds[0])/box[2], height=(bounds[3]-bounds[1])/box[3];
            var left=bounds[0]-box[0]*width, top=bounds[1]-box[1]*height;
            target=[left,top,left+width,top+height];
        }
        var layer=pswbPlace(doc,group,part.imagePath,target,part.name,'exact');
        if (cropped) {
            var backup=null;
            try {
                if (pswbSelection(doc)) {
                    backup=doc.channels.add();
                    doc.selection.store(backup);
                }
                doc.activeChannels=doc.componentChannels;
                pswbSelectLayer(layer.id);
                doc.selection.select(pswbRegionPoints(bounds,{box:[0,0,1,1]}),SelectionType.REPLACE,0,false);
                pswbAddSelectionMask();
            } finally {
                if (backup) {doc.selection.load(backup);backup.remove();}
                else doc.selection.deselect();
            }
        }
        return layer;
    }
    var target=pswbPartTarget(bounds,part.box);
    if (part.kind==='text') return pswbLayeredType(doc,group,part,target);
    var alpha=part.alphaBox;
    var width=(target[2]-target[0])/alpha[2], height=(target[3]-target[1])/alpha[3];
    var left=target[0]-alpha[0]*width, top=target[1]-alpha[1]*height;
    return pswbPlace(doc,group,part.imagePath,[left,top,left+width,top+height],part.name,'exact');
}
function pswbLayeredReceipt(doc, slots) {
    var ids=[], images=0, texts=0, backgrounds=0;
    for (var i=0;i<slots.length;i++) {
        var slot=slots[i];
        if (slot.layerId===null) continue;
        if (slot.kind==='image') images++;
        else if (slot.kind==='text') texts++;
        else backgrounds++;
        if (slot.kind!=='background') ids.push(slot.layerId);
    }
    return {documentId:doc.id,documentName:doc.name,canvas:pswbCanvas(doc),slots:slots,layerIds:ids,
        imageCount:images,editableTextCount:texts,backgroundCount:backgrounds};
}
function pswbLayeredGroupName(kind) {
    if (kind==='background') return '背景';
    return kind==='text'?'可编辑文字':'图像元素';
}
function pswbLayeredCopy(source,request) {
    var doc=null,complete=false;
    try {
        doc=app.documents.add(source.width,source.height,source.resolution,
            source.name.replace(/\.[^.]+$/,'')+(request.directed?' · 定向分层':' · 全自动分层'),
            NewDocumentMode.RGB,DocumentFill.TRANSPARENT);
        var empty=doc.activeLayer, group=null, kind=null, slots=[];
        for (var i=0;i<request.parts.length;i++) {
            var part=request.parts[i], slot={index:part.index,kind:part.kind,layerId:null};
            if (kind!==part.kind) {
                // Start a top-level group for each consecutive run, preserving cross-type occlusion.
                doc.activeLayer=doc.layers[0];
                group=doc.layerSets.add();
                group.name=pswbLayeredGroupName(part.kind);
                kind=part.kind;
            }
            slot.groupId=group.id;
            if (part.kind==='text' || part.imagePath) slot.layerId=pswbLayeredInsert(doc,group,part,request.bounds).id;
            slots.push(slot);
        }
        empty.remove();
        complete=true;
        return pswbLayeredReceipt(doc,slots);
    } catch(error) {
        error.rolledBack=true;
        throw error;
    } finally {
        if (!complete) {pswbCloseTemporary(doc);app.activeDocument=source;}
    }
}
function pswbLayeredDocument(id) {
    for (var i=0;i<app.documents.length;i++) if (app.documents[i].id===id) return app.documents[i];
    pswbError('photoshop_layered_copy_closed','原分层副本已关闭。请在该副本仍打开时补层。现有素材已保留。');
}
function pswbLayeredFind(doc,id) {
    var path=pswbFindLayerPath(doc.layers,id,[]), current=doc;
    if (!path) return null;
    for (var i=0;i<path.length;i++) current=current.layers[path[i]];
    return current;
}
function pswbLayeredGroups(doc,copy) {
    var canvas=pswbCanvas(doc), groups={};
    for (var i=0;i<canvas.length;i++) {
        if (copy.canvas[i]!==canvas[i]) pswbError('photoshop_layered_copy_changed','分层副本的画布规格已改变，无法安全原位补层。');
    }
    for (var i=0;i<copy.slots.length;i++) {
        var id=copy.slots[i].groupId;
        if (groups[id]) continue;
        var group=pswbLayeredFind(doc,id);
        if (!group || group.typename!=='LayerSet') pswbError('photoshop_layered_group_missing','原分层组已不存在，无法回贴到原组。');
        groups[id]=group;
    }
    return groups;
}
function pswbPatchLayeredCopy(doc,request,groups) {
    var slots=request.copy.slots, activeId=doc.activeLayer.id;
    for (var i=0;i<request.parts.length;i++) {
        var part=request.parts[i], index=-1;
        for (var j=0;j<slots.length;j++) if (slots[j].index===part.index) {index=j;break;}
        if (index<0 || slots[index].kind!==part.kind || slots[index].layerId!==null) {
            pswbError('photoshop_layered_slot_changed','补层项与原分层方案不匹配。');
        }
        var slot=slots[index], group=groups[slot.groupId], anchor=null, placement;
        for (var j=index+1;j<slots.length && slots[j].groupId===slot.groupId;j++) {
            anchor=slots[j].layerId!==null ? pswbLayeredFind(doc,slots[j].layerId) : null;
            if (anchor && anchor.parent.id===group.id) {placement=ElementPlacement.PLACEAFTER;break;}
            anchor=null;
        }
        if (!anchor) for (var j=index-1;j>=0 && slots[j].groupId===slot.groupId;j--) {
            anchor=slots[j].layerId!==null ? pswbLayeredFind(doc,slots[j].layerId) : null;
            if (anchor && anchor.parent.id===group.id) {placement=ElementPlacement.PLACEBEFORE;break;}
            anchor=null;
        }
        var layer=pswbLayeredInsert(doc,group,part,request.bounds);
        if (anchor) layer.move(anchor,placement);
        slot.layerId=layer.id;
    }
    pswbSelectLayer(activeId);
    return pswbLayeredReceipt(doc,slots);
}
function pswbSplitCopy(doc, request) {
    var name = doc.name.replace(/\.[^\.]+$/, '') + ' · 分层副本';
    var copy = null, isolated = null, complete = false;
    try {
        var source = doc;
        if (request.layerId) {
            var indices = pswbFindLayerPath(doc.layers, request.layerId, []);
            if (!indices) pswbError('photoshop_layer_missing', '取图时选择的图层已经不存在。');
            isolated = doc.duplicate('__PSWB_LAYER_' + request.id, false);
            pswbIsolate(isolated, indices);
            source = isolated;
        }
        var nativeLayers = request.mode === 'native';
        copy = source.duplicate(name, !nativeLayers);
        app.activeDocument = copy;
        var ids = [];
        if (nativeLayers && request.upgradeMovable && pswbLegacyMovableCopy(copy)) {
            pswbUpgradeMovable(copy);
            complete = true;
            return {documentId:copy.id, layerIds:[], mode:'native', documentName:copy.name, upgradedMovable:true};
        }
        if (!nativeLayers) {
            // Only the copy is converted: Photoshop does not support pixel
            // layers in indexed and one-bit documents.
            if (copy.mode === DocumentMode.INDEXEDCOLOR) copy.changeMode(ChangeMode.RGB);
            if (copy.mode === DocumentMode.BITMAP) copy.changeMode(ChangeMode.GRAYSCALE);
            var base = copy.activeLayer, opaqueBackground = base.isBackgroundLayer;
            if (base.isBackgroundLayer) base.isBackgroundLayer = false;
            base = copy.activeLayer;
            if (base.allLocked) base.allLocked = false;
            base.name = '其余原图像素';
            copy.activeChannels = copy.componentChannels;
            copy.selection.deselect();
            if (request.mode === 'semantic') {
                var result = pswbSemanticLayers(copy, base, request, opaqueBackground);
                complete = true;
                return result;
            }
            // Process the topmost region first. Layer via Cut keeps its absolute
            // position and removes those pixels from the remainder exactly once.
            for (var i = request.parts.length - 1; i >= 0; i--) {
                var part = request.parts[i], points = pswbRegionPoints(request.bounds, part);
                copy.activeLayer = base;
                copy.selection.select(points, SelectionType.REPLACE, 0, false);
                if (!pswbSelection(copy)) continue;
                try {
                    executeAction(pswbChar('CtTL'), undefined, DialogModes.NO);
                } catch (cutError) {
                    // A lower region can be wholly covered by an upper one.
                    // Only skip an empty selection; propagate real host errors.
                    if (pswbHasSelectedPixels(copy)) throw cutError;
                    continue;
                }
                copy.activeLayer.name = part.name;
                ids.unshift(copy.activeLayer.id);
            }
            if (!ids.length) pswbError('photoshop_empty_regions', '识别区域没有可拆出的像素，请调整拆分要求后再试。');
            copy.selection.deselect();
            pswbSelectLayer(ids[ids.length - 1]);
        }
        complete = true;
        return { documentId: copy.id, layerIds: ids, mode: request.mode, documentName: copy.name };
    } catch (error) {
        if (request.mode === 'semantic') error.rolledBack = true;
        throw error;
    } finally {
        if (!complete) pswbCloseTemporary(copy);
        pswbCloseTemporary(isolated);
        app.activeDocument = complete ? copy : doc;
    }
}
function pswbText(group, part, target, doc) {
    var layer = group.artLayers.add();
    layer.kind = LayerKind.TEXT;
    layer.name = part.name;
    var item = layer.textItem;
    item.kind = TextType.PARAGRAPHTEXT;
    item.position = [pswbPx(target[0]), pswbPx(target[1])];
    item.width = pswbPx(Math.max(1, target[2] - target[0]));
    item.height = pswbPx(Math.max(1, target[3] - target[1]));
    var lines = part.text.split('\r').length;
    var fontSize = part.size || (target[3] - target[1]) * 0.8 * 72 / doc.resolution / lines;
    item.size = UnitValue(Math.max(1, Math.min(fontSize, 720)), 'pt');
    item.color = pswbColor(part.color);
    item.justification = Justification.LEFT;
    item.contents = part.text;
    return layer;
}
function pswbSplit(doc, request) {
    var backup = null;
    try {
        if (pswbSelection(doc)) {
            backup = doc.channels.add();
            backup.name = '__PSWB_SPLIT_SELECTION_' + request.id;
            doc.selection.store(backup);
        }
        doc.activeChannels = doc.componentChannels;
        doc.selection.deselect();
        var group = doc.layerSets.add();
        group.name = request.name;
        var layerIds = [];
        // The model lists bottom-to-top. Photoshop adds each new layer at the top.
        for (var i = 0; i < request.parts.length; i++) {
            var part = request.parts[i], target = pswbPartTarget(request.bounds, part.box);
            var layer = part.kind === 'text' ? pswbText(group, part, target, doc) : pswbPlace(doc, group, part.imagePath, target, part.name, 'contain');
            layerIds.push(layer.id);
        }
        return { documentId: doc.id, groupId: group.id, layerIds: layerIds };
    } finally {
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
    }
}
function pswbHasMask(layerId) {
    var reference = new ActionReference();
    reference.putIdentifier(pswbId('layer'), layerId);
    var descriptor = executeActionGet(reference);
    var key = pswbId('hasUserMask');
    return descriptor.hasKey(key) && descriptor.getBoolean(key);
}
function pswbCutout(doc, request) {
    if (request.layerId) pswbSelectLayer(request.layerId);
    var source = doc.activeLayer;
    if (source.typename !== 'ArtLayer' || (source.kind !== LayerKind.NORMAL && source.kind !== LayerKind.SMARTOBJECT)) {
        pswbError('photoshop_cutout_layer', '请选择一张像素图层或智能对象进行抠图。');
    }
    if (!source.visible) pswbError('photoshop_cutout_layer', '请先显示需要抠图的图层。');
    var backup = null, phase = '保存当前选区';
    try {
        if (pswbSelection(doc)) {
            backup = doc.channels.add();
            backup.name = '__PSWB_CUTOUT_SELECTION_' + request.id;
            doc.selection.store(backup);
        }
        doc.activeChannels = doc.componentChannels;
        doc.selection.deselect();
        phase = '复制图层';
        var cutout = source.duplicate();
        phase = '选择复制图层';
        pswbSelectLayer(cutout.id);
        phase = '整理复制图层';
        if (cutout.allLocked) cutout.allLocked = false;
        if (cutout.isBackgroundLayer) cutout.isBackgroundLayer = false;
        if (cutout.grouped) cutout.grouped = false;
        if (pswbHasMask(cutout.id)) {
            executeAction(pswbId('newPlacedLayer'), new ActionDescriptor(), DialogModes.NO);
            cutout = doc.activeLayer;
        }

        // Photoshop's Select Subject supports the active duplicate without
        // rasterizing or unlocking the original source layer.
        phase = '识别主体';
        var options = new ActionDescriptor();
        options.putBoolean(pswbId('sampleAllLayers'), false);
        var selected = false;
        try {
            executeAction(pswbId('autoCutout'), options, DialogModes.NO);
            selected = !!pswbSelection(doc);
        } catch (subjectError) {}
        phase = '创建可编辑蒙版';
        if (selected) {
            pswbAddSelectionMask();
        } else {
            try { executeAction(pswbId('removeBackground'), new ActionDescriptor(), DialogModes.NO); }
            catch (removeError) {
                pswbError('photoshop_no_cutout', 'Photoshop ' + app.version +
                    ' 未能用“选择主体”或“移除背景”建立蒙版。可在原图手动框选后使用选区重绘。');
            }
            cutout = doc.activeLayer;
        }
        if (!pswbHasMask(cutout.id)) {
            pswbError('photoshop_no_cutout', 'Photoshop 没有找到可抠出的主体。请选择主体更清晰的像素图层重试。');
        }
        phase = '显示抠图结果';
        cutout.name = source.name + ' · 抠图';
        source.visible = false;
        doc.selection.deselect();
        doc.activeChannels = doc.componentChannels;
        pswbSelectLayer(cutout.id);
        return { documentId: doc.id, sourceLayerId: source.id, layerId: cutout.id, editableMask: true };
    } catch (error) {
        if (error.code) throw error;
        pswbError('photoshop_cutout_native', 'Photoshop 在「' + phase + '」时出错。' + String(error.message || error));
    } finally {
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
    }
}
function pswbCutoutSelection(doc, request) {
    var ids=request.layerIds;
    if (!ids || ids.length<=1) return pswbMutate(doc,'图像工作台 · 一键抠图',function(){return pswbCutout(doc,request);});
    var results=[], outputs=[], layerId, name;
    for (var i=0;i<ids.length;i++) {
        layerId=ids[i]; name='#'+layerId;
        try {
            pswbSelectLayer(layerId);
            name=doc.activeLayer.name;
            var item=pswbMutate(doc,'图像工作台 · 抠出 '+name,function(){
                return pswbCutout(doc,{id:request.id,layerId:layerId});
            });
            results.push({sourceLayerId:layerId,name:name,layerId:item.layerId});
            outputs.push(item.layerId);
        } catch(error) {
            if (error.uncertain) throw error;
            results.push({sourceLayerId:layerId,name:name,error:String(error.message || error)});
        }
    }
    var selection=outputs.length ? outputs : ids;
    for (var j=0;j<selection.length;j++) pswbSelectLayer(selection[j], j>0);
    return {documentId:doc.id,items:results,successful:outputs.length};
}
function pswbMutate(doc, name, callback) {
    var before = doc.activeHistoryState, outcome, caught = null;
    var functionName = '__pswbOperation';
    var hadPreviousFunction = typeof $.global[functionName] !== 'undefined';
    var previousFunction = $.global[functionName];
    $.global[functionName] = function () {
        try { outcome = callback(); }
        catch (error) { caught = error; }
    };
    try {
        doc.suspendHistory(name, '$.global.__pswbOperation()');
        if (caught) throw caught;
        if (!outcome) throw new Error('Photoshop 未确认历史操作。');
        return outcome;
    } catch (error) {
        try {
            app.activeDocument = doc;
            doc.activeHistoryState = before;
        } catch (rollback) {
            var uncertain = new Error('Photoshop 操作失败且无法自动恢复，请检查当前文档。');
            uncertain.code = 'photoshop_unknown';
            uncertain.uncertain = true;
            throw uncertain;
        }
        error.rolledBack = true;
        throw error;
    } finally {
        if (hadPreviousFunction) $.global[functionName] = previousFunction;
        else delete $.global[functionName];
    }
}
function pswbAgentCheck(doc, target) {
    if (!target) return;
    if ((doc ? doc.id : null) !== target.documentId ||
        (doc && (doc.activeLayer.id !== target.activeLayerId || pswbHistory().id !== target.historyId))) {
        pswbError('photoshop_target_changed', '当前 Photoshop 文档、图层或编辑历史已变更，请重新读取画布。');
    }
}
function pswbHexByte(n) {
    var v = Math.max(0, Math.min(255, Math.round(n)));
    return ('0' + v.toString(16)).slice(-2).toUpperCase();
}
function pswbHexColor(r, g, b) {
    return '#' + pswbHexByte(r) + pswbHexByte(g) + pswbHexByte(b);
}
function pswbBlendMode(mode) {
    if (typeof BlendMode === 'undefined') return null;
    var map = {
        normal: BlendMode.NORMAL, dissolve: BlendMode.DISSOLVE,
        darken: BlendMode.DARKEN, multiply: BlendMode.MULTIPLY,
        colorBurn: BlendMode.COLORBURN, linearBurn: BlendMode.LINEARBURN,
        lighten: BlendMode.LIGHTEN, screen: BlendMode.SCREEN,
        colorDodge: BlendMode.COLORDODGE, linearDodge: BlendMode.LINEARDODGE,
        overlay: BlendMode.OVERLAY, softLight: BlendMode.SOFTLIGHT,
        hardLight: BlendMode.HARDLIGHT, vividLight: BlendMode.VIVIDLIGHT,
        linearLight: BlendMode.LINEARLIGHT, pinLight: BlendMode.PINLIGHT,
        difference: BlendMode.DIFFERENCE, exclusion: BlendMode.EXCLUSION,
        hue: BlendMode.HUE, saturation: BlendMode.SATURATION,
        color: BlendMode.COLORBLEND, luminosity: BlendMode.LUMINOSITY
    };
    return map.hasOwnProperty(mode) ? map[mode] : null;
}
function pswbBlendName(value) {
    if (typeof BlendMode === 'undefined' || value === undefined || value === null) return undefined;
    var names = [
        ['normal', BlendMode.NORMAL], ['dissolve', BlendMode.DISSOLVE],
        ['darken', BlendMode.DARKEN], ['multiply', BlendMode.MULTIPLY],
        ['colorBurn', BlendMode.COLORBURN], ['linearBurn', BlendMode.LINEARBURN],
        ['lighten', BlendMode.LIGHTEN], ['screen', BlendMode.SCREEN],
        ['colorDodge', BlendMode.COLORDODGE], ['linearDodge', BlendMode.LINEARDODGE],
        ['overlay', BlendMode.OVERLAY], ['softLight', BlendMode.SOFTLIGHT],
        ['hardLight', BlendMode.HARDLIGHT], ['vividLight', BlendMode.VIVIDLIGHT],
        ['linearLight', BlendMode.LINEARLIGHT], ['pinLight', BlendMode.PINLIGHT],
        ['difference', BlendMode.DIFFERENCE], ['exclusion', BlendMode.EXCLUSION],
        ['hue', BlendMode.HUE], ['saturation', BlendMode.SATURATION],
        ['color', BlendMode.COLORBLEND], ['luminosity', BlendMode.LUMINOSITY]
    ];
    for (var i = 0; i < names.length; i++) {
        if (names[i][1] === value) return names[i][0];
    }
    return undefined;
}
function pswbHasLayerEffects(layerId) {
    var ref = new ActionReference();
    ref.putIdentifier(pswbId('layer'), layerId);
    var desc = executeActionGet(ref);
    return desc.hasKey(pswbId('layerEffects'));
}
function pswbSafeBounds(layer) {
    try {
        var b = layer.bounds;
        if (b && b.length === 4) {
            return [b[0].as('px'), b[1].as('px'), b[2].as('px'), b[3].as('px')];
        }
    } catch (ignoredBounds) {}
    return null;
}
function pswbAgentLayerInfo(layer, parentId) {
    var group = layer.typename === 'LayerSet';
    var row = {id:layer.id, name:String(layer.name).slice(0,160), parentId:parentId,
        kind:group ? 'group' : String(layer.kind).replace(/^LayerKind\./i,'').toLowerCase(),
        visible:layer.visible, opacity:layer.opacity};
    if (!group) {
        try { row.clipped = Boolean(layer.grouped); } catch (unsupportedClipping) {}
        try { if (layer.fillOpacity !== undefined) row.fillOpacity = Math.round(layer.fillOpacity); } catch (e) {}
    }
    try {
        var bm = pswbBlendName(layer.blendMode);
        if (bm) row.blendMode = bm;
    } catch (e) {}
    try {
        if (typeof executeActionGet === 'function') {
            if (!group) row.hasMask = pswbHasMask(layer.id);
            row.hasEffects = pswbHasLayerEffects(layer.id);
        }
    } catch (e) {}
    try {
        var bounds = layer.bounds;
        row.bounds = [bounds[0].as('px'),bounds[1].as('px'),bounds[2].as('px'),bounds[3].as('px')];
        row.locked = layer.allLocked;
        if (!group && layer.kind === LayerKind.TEXT) {
            var item = layer.textItem;
            row.text = String(item.contents).slice(0,320);
            row.size = item.size.as('pt');
            row.font = String(item.font);
            try { var c = item.color.rgb; row.color = pswbHexColor(c.red, c.green, c.blue); } catch (mixedColor) {}
            try {
                row.align = item.justification === Justification.CENTER ? 'center' :
                    (item.justification === Justification.RIGHT ? 'right' : 'left');
            } catch (mixedAlign) {}
            try {
                if (typeof Direction !== 'undefined' && item.direction !== undefined) {
                    row.direction = item.direction === Direction.VERTICAL ? 'vertical' : 'horizontal';
                }
            } catch (dirError) {}
        }
    } catch (unsupportedProperty) {}
    return row;
}
function pswbAgentPreview(doc, request) {
    var copy = null;
    try {
        copy = doc.duplicate('__PSWB_AGENT_PREVIEW_' + request.id, true);
        if (copy.mode !== DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
        copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        var width = copy.width.as('px'), height = copy.height.as('px');
        var scale = Math.min(1, 1024 / Math.max(width,height));
        if (scale < 1) copy.resizeImage(pswbPx(Math.max(1,Math.round(width * scale))),
            pswbPx(Math.max(1,Math.round(height * scale))),null,ResampleMethod.BICUBIC);
        copy.flatten();
        copy.convertProfile('sRGB IEC61966-2.1', Intent.RELATIVECOLORIMETRIC, true, false);
        var options = new JPEGSaveOptions();
        options.quality = 8;
        copy.saveAs(new File(request.previewPath),options,true,Extension.LOWERCASE);
    } finally {
        pswbCloseTemporary(copy);
        app.activeDocument = doc;
    }
}
function pswbAgentInspect(doc, request) {
    pswbAgentCheck(doc,request.target);
    var query = request.nameContains ? request.nameContains.toLowerCase() : '';
    var paged = request.offset !== undefined || request.limit !== undefined || !!query;
    var offset = request.offset || 0, limit = request.limit || 160;
    if (!doc) {
        var empty = {documentId:null, activeLayerId:null, historyId:null, layers:[], selection:null};
        if (paged) {
            empty.layerOffset = offset;
            empty.nextLayerOffset = null;
            empty.layersTruncated = false;
            empty.activeLayer = null;
            if (query) empty.nameContains = request.nameContains;
        }
        return empty;
    }
    var active = doc.activeLayer, activeInfo = null, layers = [], index = 0, truncated = false;
    function visit(items,parentId) {
        for (var i = 0, count = items.length; i < count && !truncated; i++) {
            var layer = items[i];
            if ((!query || String(layer.name).toLowerCase().indexOf(query) !== -1) && index++ >= offset) {
                if (layers.length >= limit) { truncated = true; return; }
                var info = pswbAgentLayerInfo(layer,parentId);
                if (query || (layer.parent && layer.parent.typename === 'LayerSet')) {
                    info.groupPath = [];
                    for (var parent = layer.parent; parent && parent.typename === 'LayerSet'; parent = parent.parent) {
                        info.groupPath.unshift(String(parent.name).slice(0,160));
                    }
                }
                layers.push(info);
                if (layer.id === active.id) activeInfo = info;
            }
            if (layer.typename === 'LayerSet') visit(layer.layers,layer.id);
        }
    }
    visit(doc.layers,null);
    if (!activeInfo) {
        activeInfo = pswbAgentLayerInfo(active,active.parent && active.parent.typename === 'LayerSet' ? active.parent.id : null);
        if (!paged) layers.push(activeInfo);
    }
    var result = {documentId:doc.id, name:doc.name, width:doc.width.as('px'), height:doc.height.as('px'),
        resolution:doc.resolution, mode:String(doc.mode), activeLayerId:active.id, historyId:pswbHistory().id,
        selection:pswbSelection(doc), activeLayer:activeInfo, layers:layers, layersTruncated:truncated,
        layerOffset:offset, nextLayerOffset:truncated ? offset + limit : null};
    if (query) result.nameContains = request.nameContains;
    if (request.previewPath) {
        try { pswbAgentPreview(doc,request); result.previewReady = true; }
        catch (previewError) { result.previewError = '当前文档无法生成预览。'; }
    }
    return result;
}
function pswbAgentRGB(color) {
    return [parseInt(color.substr(1,2),16),parseInt(color.substr(3,2),16),parseInt(color.substr(5,2),16)];
}
function pswbPutRGBColor(desc, key, hexColor) {
    var rgb = pswbAgentRGB(hexColor), c = new ActionDescriptor();
    c.putDouble(pswbChar('Rd  '), rgb[0]);
    c.putDouble(pswbChar('Grn '), rgb[1]);
    c.putDouble(pswbChar('Bl  '), rgb[2]);
    desc.putObject(key, pswbChar('RGBC'), c);
}
function pswbAgentText(doc, args, create) {
    var layer = create ? doc.artLayers.add() : doc.activeLayer;
    if (create) layer.kind = LayerKind.TEXT;
    if (layer.typename !== 'ArtLayer' || layer.kind !== LayerKind.TEXT) {
        pswbError('photoshop_text_layer','请选择可编辑的文字图层。');
    }
    var item = layer.textItem;
    if (args.boxWidth !== undefined && args.boxHeight !== undefined) {
        if (item.kind !== TextType.PARAGRAPHTEXT) item.kind = TextType.PARAGRAPHTEXT;
        item.width = pswbPx(args.boxWidth);
        item.height = pswbPx(args.boxHeight);
    } else if (create) {
        item.kind = TextType.POINTTEXT;
    }
    if (create) item.position = [pswbPx(args.x),pswbPx(args.y)];
    if (args.font !== undefined) {
        var font = pswbTextFont(app.fonts,{fontFamily:args.font,text:''});
        if (!font) pswbError('photoshop_agent_font','Photoshop 未安装指定字体：' + args.font);
        item.font = font.postScriptName;
    }
    if (args.direction !== undefined && typeof Direction !== 'undefined') {
        item.direction = args.direction === 'vertical' ? Direction.VERTICAL : Direction.HORIZONTAL;
    }
    if (args.text !== undefined) item.contents = args.text.replace(/\r\n|\n/g,'\r');
    if (args.size !== undefined) item.size = UnitValue(args.size,'pt');
    if (args.color !== undefined) item.color = pswbColor(pswbAgentRGB(args.color));
    if (args.align !== undefined) {
        item.justification = args.align === 'center' ? Justification.CENTER :
            args.align === 'right' ? Justification.RIGHT : Justification.LEFT;
    }
    if (args.tracking !== undefined) item.tracking = args.tracking;
    if (args.leading !== undefined) {
        item.useAutoLeading = false;
        item.leading = UnitValue(args.leading, 'pt');
    }
    if (args.bold !== undefined) item.fauxBold = args.bold;
    if (args.italic !== undefined) item.fauxItalic = args.italic;
    if (args.name !== undefined) layer.name = args.name;
    return layer;
}
function pswbAgentMake(doc, layerClass, details) {
    var make = new ActionDescriptor(), ref = new ActionReference();
    ref.putClass(pswbId(layerClass));
    make.putReference(pswbId('null'),ref);
    make.putObject(pswbId('using'),pswbId(layerClass),details);
    executeAction(pswbId('make'),make,DialogModes.NO);
    return doc.activeLayer;
}
function pswbAgentRectangle(doc, args) {
    var fill = new ActionDescriptor();
    pswbPutRGBColor(fill, pswbChar('Clr '), args.color);
    var shape = new ActionDescriptor(), details = new ActionDescriptor();
    shape.putUnitDouble(pswbChar('Left'),pswbChar('#Pxl'),args.x);
    shape.putUnitDouble(pswbChar('Top '),pswbChar('#Pxl'),args.y);
    shape.putUnitDouble(pswbChar('Rght'),pswbChar('#Pxl'),args.x + args.width);
    shape.putUnitDouble(pswbChar('Btom'),pswbChar('#Pxl'),args.y + args.height);
    details.putObject(pswbChar('Type'),pswbId('solidColorLayer'),fill);
    details.putObject(pswbChar('Shp '),pswbChar('Rctn'),shape);
    var layer = pswbAgentMake(doc,'contentLayer',details);
    layer.name = args.name;
    return layer;
}
function pswbAgentShape(doc, args) {
    var fill = new ActionDescriptor();
    pswbPutRGBColor(fill, pswbChar('Clr '), args.color);
    var shape = new ActionDescriptor(), details = new ActionDescriptor();
    shape.putUnitDouble(pswbChar('Left'),pswbChar('#Pxl'),args.x);
    shape.putUnitDouble(pswbChar('Top '),pswbChar('#Pxl'),args.y);
    shape.putUnitDouble(pswbChar('Rght'),pswbChar('#Pxl'),args.x + args.width);
    shape.putUnitDouble(pswbChar('Btom'),pswbChar('#Pxl'),args.y + args.height);
    if (args.shape === 'roundedRectangle' || args.shape === 'pill') {
        var radius = args.shape === 'pill' ? Math.min(args.width, args.height) / 2 : (args.radius === undefined ? 12 : args.radius);
        var clamped = Math.max(0, Math.min(radius, args.width / 2, args.height / 2));
        if (clamped > 0) shape.putUnitDouble(pswbChar('Rds '), pswbChar('#Pxl'), clamped);
    }
    details.putObject(pswbChar('Type'),pswbId('solidColorLayer'),fill);
    details.putObject(pswbChar('Shp '),pswbChar(args.shape === 'ellipse' ? 'Elps' : 'Rctn'),shape);
    if (args.strokeColor !== undefined || args.strokeWidth !== undefined) {
        var strokeDesc = new ActionDescriptor(), sSolid = new ActionDescriptor();
        strokeDesc.putInteger(pswbId('strokeStyleVersion'), 2);
        strokeDesc.putBoolean(pswbId('strokeEnabled'), true);
        strokeDesc.putBoolean(pswbId('fillEnabled'), true);
        strokeDesc.putUnitDouble(pswbId('strokeStyleLineWidth'), pswbChar('#Pxl'), args.strokeWidth === undefined ? 2 : args.strokeWidth);
        strokeDesc.putEnumerated(pswbId('strokeStyleLineAlignment'), pswbId('strokeStyleLineAlignment'), pswbId('strokeStyleAlignInside'));
        pswbPutRGBColor(sSolid, pswbChar('Clr '), args.strokeColor || '#000000');
        strokeDesc.putObject(pswbId('strokeStyleContent'), pswbId('solidColorLayer'), sSolid);
        details.putObject(pswbId('strokeStyle'), pswbId('strokeStyle'), strokeDesc);
    }
    var layer = pswbAgentMake(doc,'contentLayer',details);
    layer.name = args.name;
    if (args.fillOpacity !== undefined) layer.fillOpacity = args.fillOpacity;
    return layer;
}
function pswbVerifyClippedBase(doc, base, layer) {
    var siblings = base.parent.layers, adjacent = false;
    for (var i = 1; i < siblings.length; i++) {
        if (siblings[i].id === base.id) { adjacent = siblings[i - 1].id === layer.id; break; }
    }
    if (!adjacent) pswbError('photoshop_clip_base','调整图层未出现在指定基底正上方，无法确认剪贴目标。');
    if (!layer.grouped) layer.grouped = true;
    if (!layer.grouped || base.grouped) pswbError('photoshop_clip_base','Photoshop 未确认图层与指定基底之间的剪贴关系。');
}
function pswbCheckClipBase(base) {
    var supported = base.typename === 'ArtLayer' && !base.grouped &&
        (base.kind === LayerKind.NORMAL || base.kind === LayerKind.SMARTOBJECT || base.kind === LayerKind.TEXT ||
         base.kind === LayerKind.SOLIDFILL || base.kind === LayerKind.GRADIENTFILL || base.kind === LayerKind.PATTERNFILL);
    if (!supported) pswbError('photoshop_clip_base','请选择未剪贴的像素、智能对象、文字、形状或填充图层作为剪贴基底。');
}
function pswbGradientStops(args) {
    var grad = new ActionDescriptor();
    grad.putString(pswbChar('Nm  '), 'Custom');
    grad.putEnumerated(pswbChar('GrdF'), pswbChar('GrdF'), pswbChar('CstS'));
    grad.putDouble(pswbChar('Intr'), 4096);
    var colors = new ActionList(), trns = new ActionList();
    var stop0 = new ActionDescriptor(), stop1 = new ActionDescriptor();
    pswbPutRGBColor(stop0, pswbChar('Clr '), args.startColor);
    stop0.putEnumerated(pswbChar('Type'), pswbChar('Clry'), pswbChar('UsrS'));
    stop0.putInteger(pswbChar('Lctn'), 0);
    stop0.putInteger(pswbChar('Mdpn'), 50);
    colors.putObject(pswbChar('Clrt'), stop0);
    for (var n=0; args.stops && n<args.stops.length; n++) {
        var middle=new ActionDescriptor();
        pswbPutRGBColor(middle,pswbChar('Clr '),args.stops[n].color);
        middle.putEnumerated(pswbChar('Type'),pswbChar('Clry'),pswbChar('UsrS'));
        middle.putInteger(pswbChar('Lctn'),Math.round(args.stops[n].at*4096));
        middle.putInteger(pswbChar('Mdpn'),50);
        colors.putObject(pswbChar('Clrt'),middle);
    }
    pswbPutRGBColor(stop1, pswbChar('Clr '), args.endColor);
    stop1.putEnumerated(pswbChar('Type'), pswbChar('Clry'), pswbChar('UsrS'));
    stop1.putInteger(pswbChar('Lctn'), 4096);
    stop1.putInteger(pswbChar('Mdpn'), 50);
    colors.putObject(pswbChar('Clrt'), stop1);
    var trn0 = new ActionDescriptor(), trn1 = new ActionDescriptor();
    trn0.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), args.startOpacity === undefined ? 100 : args.startOpacity);
    trn0.putInteger(pswbChar('Lctn'), 0);
    trn0.putInteger(pswbChar('Mdpn'), 50);
    trns.putObject(pswbChar('TrnS'), trn0);
    trn1.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), args.endOpacity === undefined ? 0 : args.endOpacity);
    trn1.putInteger(pswbChar('Lctn'), 4096);
    trn1.putInteger(pswbChar('Mdpn'), 50);
    trns.putObject(pswbChar('TrnS'), trn1);
    grad.putList(pswbChar('Clrs'), colors);
    grad.putList(pswbChar('Trns'), trns);
    return grad;
}
function pswbAgentGradient(doc, args) {
    var base = doc.activeLayer;
    if (args.clipToLayer) pswbCheckClipBase(base);
    var hasBox = args.x !== undefined && args.y !== undefined && args.width !== undefined && args.height !== undefined;
    var backup = null;
    if (hasBox) {
        if (args.x + args.width > doc.width.as('px') || args.y + args.height > doc.height.as('px') || args.x < 0 || args.y < 0) {
            pswbError('photoshop_invalid_bounds', '渐变的局部矩形范围不能超出画布。');
        }
        if (pswbSelection(doc)) {
            backup = doc.channels.add();
            doc.selection.store(backup);
        }
        pswbAgentSelectRegion(doc, {shape:'rectangle', x:args.x, y:args.y, width:args.width, height:args.height});
    }
    try {
        var grad = pswbGradientStops(args);
        var gType = new ActionDescriptor(), details = new ActionDescriptor();
        gType.putUnitDouble(pswbChar('Angl'), pswbChar('#Ang'), args.angle === undefined ? 90 : args.angle);
        gType.putEnumerated(pswbChar('Type'), pswbChar('GrdT'), pswbChar(args.style === 'radial' ? 'Rdl ' : 'Lnr '));
        gType.putObject(pswbChar('Grad'), pswbChar('Grdn'), grad);
        if (args.clipToLayer) details.putBoolean(pswbId('group'), true);
        details.putObject(pswbChar('Type'), pswbId('gradientLayer'), gType);
        pswbSelectLayer(base.id);
        var layer = pswbAgentMake(doc, 'contentLayer', details);
        layer.name = args.name;
        if (args.clipToLayer) pswbVerifyClippedBase(doc, base, layer);
        return layer;
    } finally {
        if (hasBox) {
            if (backup) { doc.selection.load(backup); backup.remove(); }
            else doc.selection.deselect();
        }
        doc.activeChannels = doc.componentChannels;
    }
}
function pswbEffectSlot(effects, single, multi) {
    var key = pswbChar(single), multiKey = multi ? pswbId(multi) : null;
    var list = multiKey && effects.hasKey(multiKey) ? effects.getList(multiKey) : null;
    var previous = effects.hasKey(key) ? effects.getObjectValue(key) : null, position = -1;
    if (list) {
        for (var i = 0; i < list.count; i++) {
            var item = list.getObjectValue(i);
            if (!item.hasKey(pswbId('present')) || item.getBoolean(pswbId('present'))) {
                position = i; previous = item; break;
            }
        }
    }
    return {
        descriptor:previous || new ActionDescriptor(), fresh:!previous,
        write:function (descriptor) {
            if (position < 0) {
                // Photoshop returns hidden *Multi placeholders even on a new PSD.
                // A placeholder overrides a new single effect if both keys are set.
                if (list) effects.erase(multiKey);
                effects.putObject(key, key, descriptor);
                return;
            }
            var replacement = new ActionList();
            for (var j = 0; j < list.count; j++) {
                replacement.putObject(list.getObjectType(j), j === position ? descriptor : list.getObjectValue(j));
            }
            effects.putList(multiKey, replacement);
        }
    };
}
function pswbAgentLayerStyle(doc, args) {
    var layer = doc.activeLayer;
    var effectsKey = pswbChar('Lefx'), infoRef = new ActionReference();
    infoRef.putIdentifier(pswbId('layer'), layer.id);
    var layerInfo = executeActionGet(infoRef);
    if (args.clear) {
        if (!layerInfo.hasKey(effectsKey)) return layer;
        executeAction(pswbId('disableLayerStyle'), new ActionDescriptor(), DialogModes.NO);
        return layer;
    }
    var lefx = layerInfo.hasKey(effectsKey) ? layerInfo.getObjectValue(effectsKey) : new ActionDescriptor();
    if (!lefx.hasKey(pswbChar('Scl '))) lefx.putUnitDouble(pswbChar('Scl '), pswbChar('#Prc'), 100);
    if (args.dropShadow) {
        var ds = args.dropShadow, shadow = pswbEffectSlot(lefx,'DrSh','dropShadowMulti'), dDesc = shadow.descriptor;
        dDesc.putBoolean(pswbChar('enab'), true);
        if (shadow.fresh) {
            dDesc.putEnumerated(pswbChar('Md  '), pswbChar('BlnM'), pswbChar('Mltp'));
            dDesc.putBoolean(pswbChar('AntA'), true);
            dDesc.putBoolean(pswbId('layerConceals'), true);
        }
        if (shadow.fresh || ds.color) pswbPutRGBColor(dDesc, pswbChar('Clr '), ds.color || '#000000');
        if (shadow.fresh || ds.opacity !== undefined) dDesc.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), ds.opacity === undefined ? 35 : ds.opacity);
        if (shadow.fresh || ds.angle !== undefined) {
            dDesc.putBoolean(pswbChar('uglg'), false);
            dDesc.putUnitDouble(pswbChar('lagl'), pswbChar('#Ang'), ds.angle === undefined ? 90 : ds.angle);
        }
        if (shadow.fresh || ds.distance !== undefined) dDesc.putUnitDouble(pswbChar('Dstn'), pswbChar('#Pxl'), ds.distance === undefined ? 8 : ds.distance);
        if (shadow.fresh || ds.spread !== undefined) dDesc.putUnitDouble(pswbChar('Ckmt'), pswbChar('#Pxl'), ds.spread === undefined ? 0 : ds.spread);
        if (shadow.fresh || ds.size !== undefined) dDesc.putUnitDouble(pswbChar('blur'), pswbChar('#Pxl'), ds.size === undefined ? 16 : ds.size);
        shadow.write(dDesc);
    }
    if (args.stroke) {
        var st = args.stroke, stroke = pswbEffectSlot(lefx,'FrFX','frameFXMulti'), sDesc = stroke.descriptor;
        var posCode = st.position === 'inside' ? 'InsF' : (st.position === 'center' ? 'CtrF' : 'OutF');
        sDesc.putBoolean(pswbChar('enab'), true);
        if (stroke.fresh || st.position) sDesc.putEnumerated(pswbChar('Styl'), pswbChar('FStl'), pswbChar(posCode));
        sDesc.putEnumerated(pswbChar('PntT'), pswbChar('FrFl'), pswbChar('SClr'));
        if (stroke.fresh) sDesc.putEnumerated(pswbChar('Md  '), pswbChar('BlnM'), pswbChar('Nrml'));
        if (stroke.fresh || st.opacity !== undefined) sDesc.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), st.opacity === undefined ? 100 : st.opacity);
        sDesc.putUnitDouble(pswbChar('Sz  '), pswbChar('#Pxl'), st.width);
        pswbPutRGBColor(sDesc, pswbChar('Clr '), st.color);
        stroke.write(sDesc);
    }
    if (args.outerGlow) {
        var og = args.outerGlow, glow = pswbEffectSlot(lefx,'OrGl',null), oDesc = glow.descriptor;
        oDesc.putBoolean(pswbChar('enab'), true);
        if (glow.fresh) oDesc.putEnumerated(pswbChar('Md  '), pswbChar('BlnM'), pswbChar('Scrn'));
        pswbPutRGBColor(oDesc, pswbChar('Clr '), og.color);
        if (glow.fresh || og.opacity !== undefined) oDesc.putUnitDouble(pswbChar('Opct'), pswbChar('#Prc'), og.opacity === undefined ? 60 : og.opacity);
        if (glow.fresh || og.spread !== undefined) oDesc.putUnitDouble(pswbChar('Ckmt'), pswbChar('#Pxl'), og.spread === undefined ? 0 : og.spread);
        oDesc.putUnitDouble(pswbChar('blur'), pswbChar('#Pxl'), og.size);
        if (glow.fresh) oDesc.putBoolean(pswbChar('AntA'), true);
        glow.write(oDesc);
    }
    var setFx = new ActionDescriptor(), ref = new ActionReference();
    ref.putProperty(pswbChar('Prpr'), pswbChar('Lefx'));
    ref.putEnumerated(pswbChar('Lyr '), pswbChar('Ordn'), pswbChar('Trgt'));
    setFx.putReference(pswbChar('null'), ref);
    setFx.putObject(pswbChar('T   '), pswbChar('Lefx'), lefx);
    executeAction(pswbChar('setd'), setFx, DialogModes.NO);
    return layer;
}
function pswbAgentAdjustment(doc, tool, args) {
    var config = new ActionDescriptor(), kind, details = new ActionDescriptor();
    var base = doc.activeLayer;
    if (args.clipToLayer) {
        pswbCheckClipBase(base);
        details.putBoolean(pswbId('group'), true);
    }
    if (tool === 'adjust_brightness_contrast') {
        kind = pswbChar('BrgC');
        config.putInteger(pswbChar('Brgh'),args.brightness);
        config.putInteger(pswbChar('Cntr'),args.contrast);
        config.putBoolean(pswbId('useLegacy'),false);
    } else if (tool === 'adjust_hue_saturation') {
        kind = pswbChar('HStr');
        var master = new ActionDescriptor(), changes = new ActionList();
        master.putInteger(pswbChar('H   '),args.hue);
        master.putInteger(pswbChar('Strt'),args.saturation);
        master.putInteger(pswbChar('Lght'),args.lightness);
        changes.putObject(pswbChar('Hst2'),master);
        config.putList(pswbChar('Adjs'),changes);
    } else if (tool === 'adjust_color_balance') {
        kind = pswbChar('ClrB');
        var vals = [args.cyanRed || 0, args.magentaGreen || 0, args.yellowBlue || 0];
        var tone = args.tone || 'midtones';
        var sh = tone === 'shadows' ? vals : [0,0,0];
        var md = tone === 'midtones' ? vals : [0,0,0];
        var hg = tone === 'highlights' ? vals : [0,0,0];
        var sl = new ActionList(), ml = new ActionList(), hl = new ActionList(), k;
        for (k = 0; k < 3; k++) { sl.putInteger(sh[k]); ml.putInteger(md[k]); hl.putInteger(hg[k]); }
        config.putList(pswbChar('ShdL'), sl);
        config.putList(pswbChar('MdtL'), ml);
        config.putList(pswbChar('HghL'), hl);
        config.putBoolean(pswbChar('PrsL'), args.preserveLuminosity !== false);
    } else if (tool === 'adjust_levels') {
        kind = pswbChar('Lvls');
        var lvlEntry = new ActionDescriptor(), lvlChnl = new ActionReference(), lvlList = new ActionList();
        lvlChnl.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Cmps'));
        lvlEntry.putReference(pswbChar('Chnl'), lvlChnl);
        if (args.blackPoint !== undefined || args.whitePoint !== undefined) {
            var inpt = new ActionList();
            inpt.putInteger(args.blackPoint === undefined ? 0 : args.blackPoint);
            inpt.putInteger(args.whitePoint === undefined ? 255 : args.whitePoint);
            lvlEntry.putList(pswbChar('Inpt'), inpt);
        }
        if (args.gamma !== undefined) lvlEntry.putDouble(pswbChar('Gmm '), args.gamma);
        if (args.outputBlack !== undefined || args.outputWhite !== undefined) {
            var otpt = new ActionList();
            otpt.putInteger(args.outputBlack === undefined ? 0 : args.outputBlack);
            otpt.putInteger(args.outputWhite === undefined ? 255 : args.outputWhite);
            lvlEntry.putList(pswbChar('Otpt'), otpt);
        }
        lvlList.putObject(pswbChar('LvlA'), lvlEntry);
        config.putEnumerated(pswbId('presetKind'), pswbId('presetKindType'), pswbId('presetKindCustom'));
        config.putList(pswbChar('Adjs'), lvlList);
    } else if (tool === 'adjust_vibrance') {
        kind = pswbId('vibrance');
        if (args.vibrance !== undefined) config.putInteger(pswbId('vibrance'), args.vibrance);
        if (args.saturation !== undefined) config.putInteger(pswbChar('Strt'), args.saturation);
    }
    details.putObject(pswbChar('Type'),kind,config);
    var layer = pswbAgentMake(doc,'adjustmentLayer',details);
    if (args.clipToLayer) pswbVerifyClippedBase(doc, base, layer);
    if (args.name !== undefined) layer.name = args.name;
    return layer;
}
function pswbAgentGroup(doc, args) {
    var parent, picked = {}, ordered = [], i;
    for (i = 0; i < args.layerIds.length; i++) {
        pswbSelectLayer(args.layerIds[i]);
        var layer = doc.activeLayer, container = layer.parent;
        if (parent && (container.typename !== parent.typename || container.id !== parent.id)) {
            pswbError('photoshop_agent_group','同一组内的图层才能一起编组。');
        }
        parent = container;
        picked[layer.id] = true;
    }
    for (i = 0; i < parent.layers.length; i++) {
        if (picked[parent.layers[i].id]) ordered.push(parent.layers[i]);
    }
    var group = parent.layerSets.add();
    group.name = args.name;
    group.move(ordered[0],ElementPlacement.PLACEBEFORE);
    for (i = ordered.length - 1; i >= 0; i--) ordered[i].move(group,ElementPlacement.INSIDE);
    return group;
}
function pswbAgentReorder(doc, layer, args) {
    if (layer.typename === 'ArtLayer' && layer.isBackgroundLayer) {
        pswbError('photoshop_reorder_background', '背景图层锁定在最底层，请先用 set_layer(locked:false) 解锁背景。');
    }
    var parent = layer.parent, siblings = parent.layers, i, idx = -1;
    for (i = 0; i < siblings.length; i++) {
        if (siblings[i].id === layer.id) { idx = i; break; }
    }
    var mode = args.placement;
    if (mode === 'front') {
        if (idx > 0) layer.move(siblings[0], ElementPlacement.PLACEBEFORE);
    } else if (mode === 'back') {
        if (idx >= 0 && idx < siblings.length - 1) {
            var last = siblings[siblings.length - 1];
            if (last.typename === 'ArtLayer' && last.isBackgroundLayer) {
                if (idx < siblings.length - 2) layer.move(last, ElementPlacement.PLACEBEFORE);
            } else {
                layer.move(last, ElementPlacement.PLACEAFTER);
            }
        }
    } else if (mode === 'forward') {
        if (idx > 0) layer.move(siblings[idx - 1], ElementPlacement.PLACEBEFORE);
    } else if (mode === 'backward') {
        if (idx >= 0 && idx < siblings.length - 1) {
            var below = siblings[idx + 1];
            if (!(below.typename === 'ArtLayer' && below.isBackgroundLayer)) {
                layer.move(below, ElementPlacement.PLACEAFTER);
            }
        }
    } else {
        pswbSelectLayer(args.targetLayerId);
        var target = doc.activeLayer;
        if (target.id === layer.id) pswbError('photoshop_reorder_self', '不能将图层相对于自身移动。');
        if (mode === 'inside') {
            if (target.typename !== 'LayerSet') pswbError('photoshop_reorder_group', 'targetLayerId 必须是图层组才能使用 inside。');
            for (var p = target; p && p.typename === 'LayerSet'; p = p.parent) {
                if (p.id === layer.id) pswbError('photoshop_reorder_cycle', '不能把图层组移入自身子组内。');
            }
            layer.move(target, ElementPlacement.INSIDE);
        } else {
            if (mode === 'after' && target.typename === 'ArtLayer' && target.isBackgroundLayer) {
                pswbError('photoshop_reorder_background', '不能将普通图层移到背景层下方。');
            }
            layer.move(target, mode === 'before' ? ElementPlacement.PLACEBEFORE : ElementPlacement.PLACEAFTER);
        }
    }
    pswbSelectLayer(layer.id);
    return doc.activeLayer;
}
function pswbAgentDelete(doc, layer, args) {
    if (args.ungroupOnly) {
        if (layer.typename !== 'LayerSet') pswbError('photoshop_ungroup_type', '只有图层组才能解散。');
        var children = [], i;
        for (i = 0; i < layer.layers.length; i++) children.push(layer.layers[i]);
        for (i = 0; i < children.length; i++) children[i].move(layer, ElementPlacement.PLACEBEFORE);
        var nextId = children.length ? children[0].id : null;
        layer.remove();
        if (nextId !== null) pswbSelectLayer(nextId);
        return {name:'delete_layer', layerId:doc.activeLayer.id, layerName:String(doc.activeLayer.name), ungroupedCount:children.length};
    }
    if (layer.parent === doc && doc.layers.length <= 1) {
        pswbError('photoshop_delete_last', '文档至少需要保留一个图层。');
    }
    if (layer.typename === 'ArtLayer' && layer.isBackgroundLayer) {
        pswbError('photoshop_delete_background', '不能直接删除背景层，请先用 set_layer(locked:false) 转为普通图层。');
    }
    if (layer.allLocked) layer.allLocked = false;
    var removedName = String(layer.name);
    layer.remove();
    return {name:'delete_layer', layerId:doc.activeLayer.id, layerName:String(doc.activeLayer.name), deletedName:removedName};
}
function pswbAgentFilter(doc, args) {
    var source = doc.activeLayer;
    if (source.typename !== 'ArtLayer' || (source.kind !== LayerKind.NORMAL && source.kind !== LayerKind.SMARTOBJECT)) {
        pswbError('photoshop_agent_filter','请选择像素图层或智能对象。');
    }
    var copy = source.duplicate();
    pswbSelectLayer(copy.id);
    if (copy.kind !== LayerKind.SMARTOBJECT) executeAction(pswbId('newPlacedLayer'),undefined,DialogModes.NO);
    var layer = doc.activeLayer;
    layer.name = args.name || source.name + (args.filter === 'gaussianBlur' ? ' · 模糊' : ' · 锐化');
    var filter = new ActionDescriptor();
    filter.putUnitDouble(pswbChar('Rds '),pswbChar('#Pxl'),args.radius);
    if (args.filter === 'gaussianBlur') executeAction(pswbChar('GsnB'),filter,DialogModes.NO);
    else {
        filter.putUnitDouble(pswbChar('Amnt'),pswbChar('#Prc'),args.amount === undefined ? 100 : args.amount);
        filter.putInteger(pswbChar('Thsh'),args.threshold || 0);
        executeAction(pswbChar('UnsM'),filter,DialogModes.NO);
    }
    return layer;
}
function pswbAgentSelectRegion(doc, args) {
    if (args.shape === 'clear') {
        if (pswbSelection(doc)) doc.selection.deselect();
        return null;
    }
    var right = args.x + args.width, bottom = args.y + args.height;
    if (right > doc.width.as('px') || bottom > doc.height.as('px')) {
        pswbError('photoshop_invalid_bounds','指定的选区超出当前画布。');
    }
    var ref = new ActionReference(), channel = new ActionDescriptor(), bounds = new ActionDescriptor();
    ref.putProperty(pswbChar('Chnl'),pswbChar('fsel'));
    channel.putReference(pswbChar('null'),ref);
    bounds.putUnitDouble(pswbChar('Left'),pswbChar('#Pxl'),args.x);
    bounds.putUnitDouble(pswbChar('Top '),pswbChar('#Pxl'),args.y);
    bounds.putUnitDouble(pswbChar('Rght'),pswbChar('#Pxl'),right);
    bounds.putUnitDouble(pswbChar('Btom'),pswbChar('#Pxl'),bottom);
    channel.putObject(pswbChar('T   '),pswbChar(args.shape === 'ellipse' ? 'Elps' : 'Rctn'),bounds);
    if (args.shape === 'ellipse') channel.putBoolean(pswbChar('AntA'),true);
    executeAction(pswbChar('setd'),channel,DialogModes.NO);
    if (args.feather) doc.selection.feather(pswbPx(args.feather));
    var selected = pswbSelection(doc);
    if (!selected) pswbError('photoshop_no_selection','选区未生成，请扩大选区或减小羽化半径。');
    return selected;
}
function pswbAgentModifySelection(doc, args) {
    var op = args.operation;
    if (op === 'fromLayerAlpha') {
        if (args.layerId !== undefined) pswbSelectLayer(args.layerId);
        var desc = new ActionDescriptor(), selRef = new ActionReference(), trspRef = new ActionReference();
        selRef.putProperty(pswbChar('Chnl'), pswbChar('fsel'));
        trspRef.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Trsp'));
        desc.putReference(pswbChar('null'), selRef);
        desc.putReference(pswbChar('T   '), trspRef);
        executeAction(pswbChar('setd'), desc, DialogModes.NO);
        var loaded = pswbSelection(doc);
        if (!loaded) pswbError('photoshop_no_selection', '该图层没有可载入的不透明像素区域。');
        return loaded;
    }
    if (!pswbSelection(doc)) pswbError('photoshop_no_selection', '当前画布没有选区。请先建立选区再执行此操作。');
    if (op === 'invert') doc.selection.invert();
    else if (op === 'expand') doc.selection.expand(pswbPx(args.pixels));
    else if (op === 'contract') doc.selection.contract(pswbPx(args.pixels));
    else if (op === 'feather') doc.selection.feather(pswbPx(args.pixels));
    else if (op === 'smooth') doc.selection.smooth(Math.round(args.pixels));
    else if (op === 'border') doc.selection.border(pswbPx(args.pixels));
    return pswbSelection(doc);
}
function pswbAgentResizeCanvas(doc, args) {
    var op = args.operation;
    if (op === 'canvasSize') {
        var anchorMap = {
            topLeft: AnchorPosition.TOPLEFT, topCenter: AnchorPosition.TOPCENTER, topRight: AnchorPosition.TOPRIGHT,
            middleLeft: AnchorPosition.MIDDLELEFT, middleCenter: AnchorPosition.MIDDLECENTER, middleRight: AnchorPosition.MIDDLERIGHT,
            bottomLeft: AnchorPosition.BOTTOMLEFT, bottomCenter: AnchorPosition.BOTTOMCENTER, bottomRight: AnchorPosition.BOTTOMRIGHT
        };
        var anchor = args.anchor && anchorMap.hasOwnProperty(args.anchor) ? anchorMap[args.anchor] : AnchorPosition.MIDDLECENTER;
        doc.resizeCanvas(pswbPx(args.width), pswbPx(args.height), anchor);
    } else if (op === 'imageSize') {
        var method = ResampleMethod.BICUBICAUTOMATIC || ResampleMethod.BICUBIC;
        doc.resizeImage(pswbPx(args.width), pswbPx(args.height), null, method);
    } else if (op === 'trimTransparent') {
        doc.trim(TrimType.TRANSPARENT, true, true, true, true);
    } else if (op === 'cropSelection') {
        var sel = pswbSelection(doc);
        if (!sel) pswbError('photoshop_no_selection', '按选区裁切需要当前画布存在选区。');
        doc.crop([pswbPx(sel[0]), pswbPx(sel[1]), pswbPx(sel[2]), pswbPx(sel[3])]);
    }
    return {name:'resize_canvas', layerId:doc.activeLayer.id, layerName:String(doc.activeLayer.name),
        operation:op, width:doc.width.as('px'), height:doc.height.as('px')};
}
function pswbAgentAlignmentBounds(layer) {
    var b = layer.bounds, bounds = [b[0].as('px'),b[1].as('px'),b[2].as('px'),b[3].as('px')];
    if (!(bounds[2] > bounds[0] && bounds[3] > bounds[1])) {
        pswbError('photoshop_align_empty','图层没有可用于对齐的内容边界。');
    }
    return bounds;
}
function pswbAgentCheckComponentChannels(doc) {
    // A layer mask can make the activeChannels getter itself unavailable in Photoshop 21.
    try {
        var active = doc.activeChannels, components = doc.componentChannels;
        var composite = active && active.length === components.length;
        for (var i = 0; composite && i < active.length; i++) {
            composite = active[i].name === components[i].name && active[i].kind === components[i].kind;
        }
        if (composite) return;
    } catch (unreadableChannels) {}
    pswbError('photoshop_channel_target','请先点选图层内容缩略图，并在通道面板选择复合颜色通道。');
}
function pswbAgentAlignOffset(mode, start, end, targetStart, targetEnd) {
    if (!mode) return 0;
    if (mode === 'center') return Math.round((targetStart + targetEnd - start - end) / 2);
    return Math.round(mode === 'left' || mode === 'top' ? targetStart - start : targetEnd - end);
}
function pswbAgentAlign(doc, layer, args) {
    for (var owner = layer; owner && owner.typename !== 'Document'; owner = owner.parent) {
        if (owner.allLocked || (owner.typename === 'ArtLayer' && (owner.isBackgroundLayer || owner.positionLocked))) {
            pswbError('photoshop_align_locked','图层或所在组已锁定位置，请选择可移动的图层。');
        }
    }
    if (layer.linkedLayers.length) pswbError('photoshop_align_linked','此图层链接了其他图层。请先确定要移动的组，或解除链接。');
    var selection = pswbSelection(doc);
    if (args.reference === 'selection' && !selection) pswbError('photoshop_no_selection','请先建立作为对齐参照的选区。');
    var target;
    if (args.reference === 'layer') {
        pswbSelectLayer(args.referenceLayerId);
        target = pswbAgentAlignmentBounds(doc.activeLayer);
        pswbSelectLayer(layer.id);
    } else {
        target = args.reference === 'selection' ? selection : [0,0,doc.width.as('px'),doc.height.as('px')];
    }
    var before = pswbAgentAlignmentBounds(layer), after = before;
    var dx = pswbAgentAlignOffset(args.horizontal,before[0],before[2],target[0],target[2]);
    var dy = pswbAgentAlignOffset(args.vertical,before[1],before[3],target[1],target[3]);
    if (dx || dy) {
        // A pixel selection can make Move translate only the selected portion of a raster layer.
        // Store the full grayscale mask, including feathering, before moving the whole layer.
        var backup = null;
        if (selection) {
            backup = doc.channels.add();
            doc.selection.store(backup);
            doc.activeChannels = doc.componentChannels;
            doc.selection.deselect();
        }
        layer.translate(pswbPx(dx),pswbPx(dy));
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
        after = pswbAgentAlignmentBounds(layer);
        for (var edge = 0; edge < 4; edge++) {
            if (Math.abs(after[edge] - before[edge] - (edge % 2 ? dy : dx)) > 0.51) {
                pswbError('photoshop_align_failed','移动后图层边界与目标不符，请检查图层蒙版或画板范围。');
            }
        }
    }
    var out = {name:'align_layer',layerId:layer.id,layerName:String(layer.name),reference:args.reference,bounds:after};
    if (args.reference === 'layer') out.referenceLayerId = args.referenceLayerId;
    return out;
}
function pswbDistributionGroupData(group) {
    var reference = new ActionReference();
    reference.putIdentifier(pswbId('layer'),group.id);
    var data = executeActionGet(reference), lockKey = pswbId('layerLocking');
    if (data.hasKey(lockKey)) {
        var lock = data.getObjectValue(lockKey), position = pswbId('protectPosition');
        if (lock.hasKey(position) && lock.getBoolean(position)) pswbError('photoshop_align_locked','图层组已锁定位置。');
    }
    return pswbArtboardRect(data);
}
function pswbArtboardRect(data) {
    var enabled = pswbId('artboardEnabled'), boardKey = pswbId('artboard');
    if (!data.hasKey(enabled) || !data.getBoolean(enabled)) return null;
    var rect = data.getObjectValue(boardKey).getObjectValue(pswbId('artboardRect'));
    return [rect.getDouble(pswbId('left')),rect.getDouble(pswbId('top')),
        rect.getDouble(pswbId('right')),rect.getDouble(pswbId('bottom'))];
}
function pswbSeriesArtboardRect(group) {
    var ref = new ActionReference();
    ref.putIdentifier(pswbId('layer'),group.id);
    return pswbArtboardRect(executeActionGet(ref));
}
function pswbSeriesTarget(doc) {
    var board = doc.activeLayer, rect = null;
    while (board && board.typename !== 'Document') {
        if (board.typename === 'LayerSet') rect = pswbSeriesArtboardRect(board);
        if (rect) break;
        board = board.parent;
    }
    return {documentId:doc.id, name:doc.name, canvas:pswbCanvas(doc),
        artboardId:rect ? board.id : null, artboardName:rect ? board.name : null,
        bounds:rect || [0,0,doc.width.as('px'),doc.height.as('px')]};
}
function pswbSeriesFindTarget(destination) {
    var doc = null, parent = null, i;
    for (i=0;i<app.documents.length;i++) if (app.documents[i].id === destination.documentId) doc = app.documents[i];
    if (!doc) pswbError('photoshop_series_closed','原排版文档已关闭。可以把已生成的页面排到新建长图。');
    app.activeDocument = doc;
    var canvas = pswbCanvas(doc);
    for (i=0;i<canvas.length;i++) if (canvas[i] !== destination.canvas[i]) {
        pswbError('photoshop_series_canvas','原文档尺寸、分辨率或颜色模式已改变。可以把已生成的页面排到新建长图。');
    }
    if (destination.artboardId === null) return {doc:doc,parent:doc};
    var path = pswbFindLayerPath(doc.layers,destination.artboardId,[]);
    if (path) {
        parent = doc;
        for (i=0;i<path.length;i++) parent = parent.layers[path[i]];
    }
    var rect = parent && parent.typename === 'LayerSet' ? pswbSeriesArtboardRect(parent) : null;
    for (i=0;i<4;i++) if (!rect || rect[i] !== destination.bounds[i]) {
        pswbError('photoshop_series_artboard','原画板已移除或尺寸、位置已改变。可以把已生成的页面排到新建长图。');
    }
    return {doc:doc,parent:parent};
}
function pswbSeriesPlan(request) {
    var sizes = [], maxWidth = 1, destination = request.destination, target = null;
    if (destination) target = pswbSeriesFindTarget(destination);
    for (var i=0;i<request.pages.length;i++) {
        var image = null, filename = request.pages[i].imagePath;
        try {
            try { image = app.open(new File(filename)); }
            catch (openError) { pswbReportImportError(openError,filename); }
            var width = image.width.as('px'), height = image.height.as('px');
            sizes.push([width,height]);
            maxWidth = Math.max(maxWidth,width);
        } finally { pswbCloseTemporary(image); }
    }
    var bounds = destination && destination.bounds, left = bounds ? Math.ceil(bounds[0]) : 0, top = bounds ? Math.ceil(bounds[1]) : 0;
    var width = bounds ? Math.floor(bounds[2]) - left : maxWidth;
    var height, heights;
    if (width < 1) pswbError('photoshop_series_width','目标画板宽度不足 1 像素。');
    for (;;) {
        height = 0; heights = [];
        for (var j=0;j<sizes.length;j++) {
            var pageHeight = Math.max(1, Math.round(width * sizes[j][1] / sizes[j][0]));
            heights.push(pageHeight); height += pageHeight;
        }
        if (bounds || height <= 30000 && width <= 30000) break;
        var maxSize = Math.max(height,width);
        var next = Math.min(width - 1, Math.floor(width * 30000 / maxSize));
        if (next < 1) pswbError('photoshop_series_height','无法在 Photoshop 长图的尺寸范围内排版这组图片。');
        width = next;
    }
    if (bounds && height > Math.floor(bounds[3]) - top) {
        pswbError('photoshop_series_height','按目标宽度 ' + width + ' 像素等比排版需要 ' + height + ' 像素高度，原' +
            (destination.artboardId === null ? '画布' : '画板') + '只有 ' + (Math.floor(bounds[3]) - top) + ' 像素。可改为新建长图。');
    }
    var boxes = [];
    for (var k=0;k<heights.length;k++) {
        boxes.push([left,top,left+width,top+heights[k]]);
        top += heights[k];
    }
    return {target:target,width:width,height:height,boxes:boxes};
}
function pswbSeriesInsert(doc,parent,request,plan) {
    var selection = null, previous = null, receipt = [], group;
    try {
        if (pswbSelection(doc)) {
            selection = doc.channels.add();
            selection.name = '__PSWB_SERIES_SELECTION_' + request.id;
            doc.selection.store(selection);
        }
        doc.activeChannels = doc.componentChannels;
        doc.selection.deselect();
        group = parent.layerSets.add();
        group.name = '图像工作台 · 套系';
        if (parent.typename === 'LayerSet' && group.parent.id !== parent.id) {
            pswbError('photoshop_series_group','套系组未建立在指定画板内。');
        }
        for (var i=0;i<request.pages.length;i++) {
            var page = request.pages[i], box = plan.boxes[i];
            var layer = pswbPlace(doc,group,page.imagePath,box,page.name,'exact');
            if (previous) layer.move(previous,ElementPlacement.PLACEAFTER);
            var frame = pswbFrame(layer);
            for (var j=0;j<4;j++) if (Math.abs(frame[j]-box[j]) > 2) {
                pswbError('photoshop_series_transform','第 ' + (i+1) + ' 页的位置或尺寸未达到排版要求。');
            }
            receipt.push({layerId:layer.id,bounds:frame});
            previous = layer;
        }
        for (var k=0;k<receipt.length;k++) if (!group.layers[k] || group.layers[k].id !== receipt[k].layerId) {
            pswbError('photoshop_series_order','Photoshop 未按预期将页面放在同一组内。');
        }
        return {documentId:doc.id, documentName:doc.name, groupId:group.id, width:plan.width, height:plan.height, pages:receipt};
    } finally {
        if (selection) {
            doc.selection.load(selection);
            selection.remove();
        }
    }
}
function pswbSeriesPlace(request) {
    var plan, doc = null, created = false;
    try { plan = pswbSeriesPlan(request); }
    catch (preflightError) { preflightError.rolledBack = true; throw preflightError; }
    if (plan.target) doc = plan.target.doc;
    else {
        try {
            doc = app.documents.add(pswbPx(plan.width),pswbPx(plan.height),72,'套系长图',NewDocumentMode.RGB,DocumentFill.TRANSPARENT);
            created = true;
        } catch (createError) { createError.rolledBack = true; throw createError; }
    }
    try {
        app.activeDocument = doc;
        return pswbMutate(doc,'图像工作台 · 套系排版',function () {
            return pswbSeriesInsert(doc,plan.target ? plan.target.parent : doc,request,plan);
        });
    } catch (error) {
        if (created) {
            try {
                doc.close(SaveOptions.DONOTSAVECHANGES);
                error.rolledBack = true;
                error.uncertain = false;
            } catch (closeError) {
                error.rolledBack = false;
                error.uncertain = true;
            }
        }
        throw error;
    }
}
function pswbDistributionCheckLayer(layer, descendants) {
    if (layer.allLocked || (layer.typename === 'ArtLayer' && (layer.isBackgroundLayer || layer.positionLocked))) {
        pswbError('photoshop_align_locked','背景、锁定图层及包含锁定成员的组无法参与排布。');
    }
    if (layer.linkedLayers.length) pswbError('photoshop_align_linked','请先解除参与排布的图层或组成员与其他图层的链接。');
    var board = null;
    if (layer.typename === 'LayerSet') {
        board = pswbDistributionGroupData(layer);
        if (descendants) {
            if (board) pswbError('photoshop_distribute_scope','请选择画板中的内容图层，不能移动整块画板。');
            for (var i = 0; i < layer.layers.length; i++) pswbDistributionCheckLayer(layer.layers[i],true);
        }
    }
    return board;
}
function pswbDistributionPlan(doc,args) {
    var ids = args.layerIds, wanted = {}, i, j;
    if (!ids || ids.length < 3 || ids.length > 40 || (args.axis !== 'horizontal' && args.axis !== 'vertical') ||
        (args.gapPx !== undefined && !(args.gapPx >= 0 && args.gapPx <= 30000 && args.gapPx === Math.floor(args.gapPx)))) {
        pswbError('photoshop_distribute_args','等间距排布需要 3 至 40 个图层 ID、排布轴和可选的非负整数像素间距。');
    }
    for (i = 0; i < ids.length; i++) {
        if (wanted[ids[i]]) pswbError('photoshop_distribute_args','目标图层 ID 重复。');
        wanted[ids[i]] = true;
    }
    var path = pswbFindLayerPath(doc.layers,ids[0],[]), parent = doc, items = [];
    if (!path) pswbError('photoshop_distribute_scope','找不到目标图层，请重新读取图层列表。');
    var frame = [0,0,doc.width.as('px'),doc.height.as('px')];
    for (i = 0; i < path.length - 1; i++) {
        parent = parent.layers[path[i]];
        var board = pswbDistributionCheckLayer(parent,false);
        if (board) frame = board;
    }
    var siblings = parent.layers;
    for (i = 0; i < siblings.length; i++) {
        var layer = siblings[i];
        if (!wanted[layer.id]) continue;
        pswbDistributionCheckLayer(layer,true);
        if (layer.grouped || (i > 0 && siblings[i - 1].grouped)) {
            pswbError('photoshop_distribute_scope','请将剪贴组整体编组后排布，以保留图层之间的剪贴关系。');
        }
        items.push({layer:layer,layerId:layer.id,before:pswbAgentAlignmentBounds(layer)});
    }
    if (items.length !== ids.length) pswbError('photoshop_distribute_scope','目标图层必须位于同一父级，不能同时选择父组与子层。请重新核对图层 ID。');
    var start = args.axis === 'horizontal' ? 0 : 1, end = start + 2, last = items.length - 1;
    items.sort(function(a,b){ return a.before[start] - b.before[start] || a.layerId - b.layerId; });
    var occupied = 0, first = items[0].before[start];
    for (i = 0; i <= last; i++) occupied += items[i].before[end] - items[i].before[start];
    var fixed = args.gapPx !== undefined;
    var gap = fixed ? args.gapPx : (items[last].before[end] - first - occupied) / last;
    if (gap < 0 || first < frame[start] || first + occupied + last * gap > frame[end] + 0.001) {
        pswbError('photoshop_distribute_space','当前画布、画板或两端范围容不下这些图层和间距。');
    }
    var used = 0, moves = 0;
    for (j = 0; j <= last; j++) {
        var item = items[j], offset = fixed ? j * gap : Math.round(j * gap);
        item.delta = !fixed && j === last ? 0 : first + used + offset - item.before[start];
        if (item.delta) moves++;
        used += item.before[end] - item.before[start];
    }
    return {items:items,start:start,end:end,gap:gap,mode:fixed ? 'fixed' : 'endpoints',moves:moves,parent:parent};
}
function pswbDistributionSelection(doc) {
    var key = pswbId('targetLayersIDs'), reference = new ActionReference();
    reference.putProperty(pswbId('property'),key);
    reference.putEnumerated(pswbId('document'),pswbId('ordinal'),pswbId('targetEnum'));
    var data = executeActionGet(reference), active = doc.activeLayer.id, ids = [];
    if (data.hasKey(key)) {
        var list = data.getList(key);
        for (var i = 0; i < list.count; i++) {
            var id = list.getReference(i).getIdentifier();
            if (id !== active) ids.push(id);
        }
        if (!list.count) return ids;
    }
    ids.push(active);
    return ids;
}
function pswbAgentDistribute(doc,args) {
    pswbAgentCheckComponentChannels(doc);
    var plan = pswbDistributionPlan(doc,args), items = plan.items, i, backup = null;
    var result = {name:'distribute_layers',axis:args.axis,mode:plan.mode,gapPx:plan.gap,
        actualGaps:[],layerIds:[],layers:[],movedCount:plan.moves};
    if (plan.moves) {
        var original = pswbDistributionSelection(doc);
        if (pswbSelection(doc)) {
            backup = doc.channels.add();
            doc.selection.store(backup);
            doc.activeChannels = doc.componentChannels;
            doc.selection.deselect();
        }
        // The enclosing suspendHistory transaction restores all previous moves, channel and selection on any failure.
        for (i = 0; i < items.length; i++) {
            var moving = items[i];
            if (!moving.delta) continue;
            pswbSelectLayer(moving.layerId);
            doc.activeChannels = doc.componentChannels;
            moving.layer.translate(pswbPx(plan.start === 0 ? moving.delta : 0),pswbPx(plan.start === 1 ? moving.delta : 0));
        }
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
        doc.activeChannels = doc.componentChannels;
        for (i = 0; i < original.length; i++) pswbSelectLayer(original[i],i > 0);
        if (!original.length) executeAction(pswbId('selectNoLayers'),new ActionDescriptor(),DialogModes.NO);
    }
    var minimum = Infinity, maximum = -Infinity;
    for (i = 0; i < items.length; i++) {
        var entry = items[i], after = pswbAgentAlignmentBounds(entry.layer), parent = entry.layer.parent;
        if (parent.typename !== plan.parent.typename || parent.id !== plan.parent.id) {
            pswbError('photoshop_distribute_verify','移动后图层父级发生变化，无法确认排布结果。');
        }
        for (var edge = 0; edge < 4; edge++) {
            var expected = entry.before[edge] + (edge % 2 === plan.start ? entry.delta : 0);
            if (Math.abs(after[edge] - expected) > 0.01) pswbError('photoshop_distribute_verify','移动后内容边界与目标位置不符。');
        }
        if (i) {
            var actual = after[plan.start] - result.layers[i - 1].after[plan.end];
            minimum = Math.min(minimum,actual);
            maximum = Math.max(maximum,actual);
            result.actualGaps.push(actual);
        }
        result.layerIds.push(entry.layerId);
        result.layers.push({layerId:entry.layerId,before:entry.before,after:after});
    }
    if (minimum < -0.01 || maximum - minimum > 1.01 ||
        (plan.mode === 'fixed' && (Math.abs(maximum-plan.gap) > 0.01 || Math.abs(minimum-plan.gap) > 0.01))) {
        pswbError('photoshop_distribute_verify','Photoshop 回读的边缘间距未达到目标精度。');
    }
    return result;
}
function pswbTypeReceipt(layer, args, receipt) {
    var contents = String(layer.textItem.contents);
    if (args.text !== undefined && contents.replace(/\r\n?/g,'\n') !== args.text.replace(/\r\n?/g,'\n')) {
        pswbError('photoshop_text_verify','Photoshop 回读的文字与指定文案不一致。');
    }
    if (!receipt.text) receipt.text = {contents:contents};
    var b = pswbSafeBounds(layer);
    if (b) receipt.bounds = b;
    return receipt;
}
function pswbAgentStep(doc, step, request) {
    var args = step.arguments, name = step.name;
    if (step.family === 'geometry') return pswbGeometryStep(doc,name,args);
    if (step.family === 'retouch') return pswbRetouchStep(doc,name,args);
    if (step.family === 'type') return pswbTypeStep(doc,name,args);
    if (name === 'distribute_layers') return pswbAgentDistribute(doc,args);
    if (name === 'resize_canvas') return pswbAgentResizeCanvas(doc,args);
    if (name === 'select_region') {
        var selected = pswbAgentSelectRegion(doc,args);
        return {name:name,layerId:doc.activeLayer.id,layerName:doc.activeLayer.name,selection:selected};
    }
    if (name === 'modify_selection') {
        var modSel = pswbAgentModifySelection(doc,args);
        return {name:name,layerId:doc.activeLayer.id,layerName:doc.activeLayer.name,operation:args.operation,selection:modSel};
    }
    if (name === 'align_layer' || args.clipToLayer || (name === 'set_layer' && args.clipped)) {
        pswbAgentCheckComponentChannels(doc);
    }
    pswbSelectLayer(args.layerId !== undefined ? args.layerId : doc.activeLayer.id);
    var layer = doc.activeLayer;
    var sourceId = layer.id, clipBaseName = args.clipToLayer ? String(layer.name) : null;
    if (name === 'align_layer') return pswbAgentAlign(doc,layer,args);
    if (name === 'delete_layer') return pswbAgentDelete(doc,layer,args);
    if (name === 'create_text' || name === 'edit_text') layer = pswbAgentText(doc,args,name === 'create_text');
    else if (name === 'create_rectangle') layer = pswbAgentRectangle(doc,args);
    else if (name === 'create_shape') layer = pswbAgentShape(doc,args);
    else if (name === 'create_gradient_fill') layer = pswbAgentGradient(doc,args);
    else if (name === 'apply_layer_style') layer = pswbAgentLayerStyle(doc,args);
    else if (['adjust_brightness_contrast','adjust_hue_saturation','adjust_color_balance','adjust_levels','adjust_vibrance'].join(',').indexOf(name) !== -1) {
        layer = pswbAgentAdjustment(doc,name,args);
    } else if (name === 'reorder_layer') {
        layer = pswbAgentReorder(doc,layer,args);
    } else if (name === 'duplicate_layer') {
        layer = layer.duplicate();
        if (args.name !== undefined) layer.name = args.name;
    } else if (name === 'set_layer') {
        if (args.locked === false && layer.typename === 'ArtLayer' && layer.isBackgroundLayer) {
            layer.isBackgroundLayer = false;
            layer = doc.activeLayer;
        }
        if (args.locked !== undefined) layer.allLocked = args.locked;
        if (args.name !== undefined) layer.name = args.name;
        if (args.opacity !== undefined) layer.opacity = args.opacity;
        if (args.fillOpacity !== undefined) layer.fillOpacity = args.fillOpacity;
        if (args.blendMode !== undefined) {
            var bm = pswbBlendMode(args.blendMode);
            if (!bm) pswbError('photoshop_blend_mode', '不支持的混合模式：' + args.blendMode);
            layer.blendMode = bm;
        }
        if (args.clipped !== undefined) {
            if (args.clipped) {
                if (layer.typename === 'LayerSet') pswbError('photoshop_clip_base', '图层组无法设为剪贴蒙版。');
                layer.grouped = true;
            } else {
                layer.grouped = false;
            }
        }
        if (args.visible !== undefined) layer.visible = args.visible;
    } else if (name === 'transform_layer') {
        var sx = args.scaleX !== undefined ? args.scaleX : args.scale;
        var sy = args.scaleY !== undefined ? args.scaleY : args.scale;
        if ((sx !== undefined && sx !== 100) || (sy !== undefined && sy !== 100)) {
            layer.resize(sx === undefined ? 100 : sx, sy === undefined ? 100 : sy, AnchorPosition.MIDDLECENTER);
        }
        if (args.flipHorizontal) layer.resize(-100, 100, AnchorPosition.MIDDLECENTER);
        if (args.flipVertical) layer.resize(100, -100, AnchorPosition.MIDDLECENTER);
        if (args.angle) layer.rotate(args.angle,AnchorPosition.MIDDLECENTER);
        if (args.dx || args.dy) layer.translate(pswbPx(args.dx || 0),pswbPx(args.dy || 0));
    } else if (name === 'group_layers') layer = pswbAgentGroup(doc,args);
    else if (name === 'smart_filter') layer = pswbAgentFilter(doc,args);
    else if (name === 'mask_selection') {
        if (!pswbSelection(doc)) pswbError('photoshop_no_selection','请先建立选区。');
        if (pswbHasMask(layer.id)) pswbError('photoshop_existing_mask','此图层已带有蒙版。');
        pswbAddSelectionMask();
    } else if (name === 'cutout_subject') {
        var cutout = pswbCutout(doc,{id:request.id,layerId:layer.id});
        pswbSelectLayer(cutout.layerId);
        layer = doc.activeLayer;
    } else pswbError('photoshop_agent_tool','无法识别此 Photoshop 工具。');
    pswbSelectLayer(layer.id);
    var receipt = {name:name,layerId:layer.id,layerName:String(layer.name)};
    if (name === 'create_text' || name === 'edit_text') return pswbTypeReceipt(layer,args,receipt);
    var b = pswbSafeBounds(layer);
    if (b) receipt.bounds = b;
    if (args.clipToLayer) {
        doc.activeChannels = doc.componentChannels;
        receipt.clippedToLayerId = sourceId;
        receipt.clippedToLayerName = clipBaseName;
    }
    return receipt;
}
function pswbListFonts(request) {
    var query = request.query ? String(request.query).toLowerCase() : '';
    var limit = request.limit || 40;
    var fonts = [], total = app.fonts.length, i;
    for (i = 0; i < total && fonts.length < limit; i++) {
        var font = app.fonts[i];
        var psName = String(font.postScriptName || '');
        var family = String(font.family || '');
        var fname = String(font.name || '');
        if (!query || psName.toLowerCase().indexOf(query) !== -1 ||
            family.toLowerCase().indexOf(query) !== -1 || fname.toLowerCase().indexOf(query) !== -1) {
            fonts.push({postScriptName:psName, family:family, name:fname, style:String(font.style || '')});
        }
    }
    return {totalInstalled:total, count:fonts.length, fonts:fonts};
}
function pswbExportDocument(doc, request) {
    if (!doc) pswbError('photoshop_no_document', '请先在 Photoshop 打开要导出的文档。');
    pswbAgentCheck(doc, request.target);
    if (request.format !== 'jpeg' && doc.bitsPerChannel === BitsPerChannelType.THIRTYTWO) {
        pswbError('photoshop_export_depth', 'PNG 支持最高 16 位/通道。请先在副本文档中将 32 位 HDR 转换为 16 位并确认色调。');
    }
    var copy = null;
    try {
        copy = doc.duplicate('__PSWB_EXPORT_' + request.id, true);
        if (copy.mode !== DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
        if (request.format === 'jpeg' || copy.bitsPerChannel !== BitsPerChannelType.SIXTEEN) {
            copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        }
        copy.convertProfile('sRGB IEC61966-2.1', Intent.RELATIVECOLORIMETRIC, true, false);
        var width = copy.width.as('px'), height = copy.height.as('px');
        if (request.maxEdgePx && Math.max(width, height) > request.maxEdgePx) {
            var scale = request.maxEdgePx / Math.max(width, height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
            copy.resizeImage(pswbPx(width), pswbPx(height), null, ResampleMethod.BICUBIC);
        }
        if (request.format === 'jpeg') {
            copy.flatten();
            var jpgOpts = new JPEGSaveOptions();
            jpgOpts.quality = request.quality || 10;
            copy.saveAs(new File(request.outputPath), jpgOpts, true, Extension.LOWERCASE);
        } else {
            pswbSavePng(copy, request.outputPath);
        }
        return {documentId:doc.id, name:doc.name, format:request.format || 'png', width:width, height:height, outputPath:request.outputPath};
    } finally {
        pswbCloseTemporary(copy);
        app.activeDocument = doc;
    }
}
function pswbQuickCurves(doc, name, midOut) {
    var details = new ActionDescriptor(), initial = new ActionDescriptor();
    initial.putEnumerated(pswbId('presetKind'), pswbId('presetKindType'), pswbId('presetKindDefault'));
    details.putObject(pswbChar('Type'), pswbChar('Crvs'), initial);
    var layer = pswbAgentMake(doc, 'adjustmentLayer', details);
    var target = new ActionReference(), update = new ActionDescriptor(), custom = new ActionDescriptor();
    var adjustments = new ActionList(), entry = new ActionDescriptor(), chnl = new ActionReference(), knots = new ActionList();
    chnl.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Cmps'));
    entry.putReference(pswbChar('Chnl'), chnl);
    var pts = [[0, 0], [128, midOut], [255, 255]], i;
    for (i = 0; i < pts.length; i++) {
        var knot = new ActionDescriptor();
        knot.putDouble(pswbChar('Hrzn'), pts[i][0]);
        knot.putDouble(pswbChar('Vrtc'), pts[i][1]);
        knots.putObject(pswbChar('Pnt '), knot);
    }
    entry.putList(pswbChar('Crv '), knots);
    adjustments.putObject(pswbChar('CrvA'), entry);
    target.putEnumerated(pswbChar('AdjL'), pswbChar('Ordn'), pswbChar('Trgt'));
    update.putReference(pswbChar('null'), target);
    custom.putEnumerated(pswbId('presetKind'), pswbId('presetKindType'), pswbId('presetKindCustom'));
    custom.putList(pswbChar('Adjs'), adjustments);
    update.putObject(pswbChar('T   '), pswbChar('Crvs'), custom);
    executeAction(pswbChar('setd'), update, DialogModes.NO);
    // Invert the newly created white mask to black so user brushes reveal the adjustment selectively.
    executeAction(pswbChar('Invr'), new ActionDescriptor(), DialogModes.NO);
    doc.activeChannels = doc.componentChannels;
    layer.name = name;
    return layer;
}
function pswbQuickSubtract(layerId) {
    var source = new ActionReference(), calculation = new ActionDescriptor(), command = new ActionDescriptor();
    source.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('RGB '));
    source.putIdentifier(pswbChar('Lyr '), layerId);
    calculation.putReference(pswbChar('T   '), source);
    calculation.putEnumerated(pswbChar('Clcl'), pswbChar('Clcn'), pswbChar('Sbtr'));
    calculation.putDouble(pswbChar('Scl '), 1);
    calculation.putInteger(pswbChar('Ofst'), 0);
    command.putObject(pswbChar('With'), pswbChar('Clcl'), calculation);
    executeAction(pswbChar('AppI'), command, DialogModes.NO);
}
function pswbFrequencyGroupMask(doc, group, raster) {
    // Photoshop keeps unassociated RGB when it transfers pixel alpha to a mask.
    // Apply that mask once to the reconstructed group, after blurring and blending.
    pswbSelectLayer(raster.id);
    var ch = pswbChar('Chnl'), at = pswbChar('At  '), using = pswbChar('Usng');
    var mask = new ActionReference(), transfer = new ActionDescriptor();
    mask.putEnumerated(ch, ch, pswbChar('Msk '));
    transfer.putClass(pswbChar('Nw  '), ch);
    transfer.putReference(at, mask);
    transfer.putEnumerated(using, pswbChar('UsrM'), pswbChar('Trns'));
    executeAction(pswbChar('Mk  '), transfer, DialogModes.NO);
    pswbSelectLayer(group.id);
    var copyMask = new ActionDescriptor(), source = new ActionReference();
    copyMask.putClass(pswbChar('Nw  '), ch);
    copyMask.putReference(at, mask);
    source.putEnumerated(ch, ch, pswbChar('Msk '));
    source.putIdentifier(pswbChar('Lyr '), raster.id);
    copyMask.putReference(using, source);
    executeAction(pswbChar('Mk  '), copyMask, DialogModes.NO);
    pswbSelectLayer(raster.id);
    var remove = new ActionDescriptor();
    remove.putReference(pswbChar('null'), mask);
    remove.putBoolean(pswbChar('Aply'), false);
    executeAction(pswbChar('Dlt '), remove, DialogModes.NO);
    doc.activeChannels = doc.componentChannels;
}
function pswbQuickAction(doc, request) {
    if (!doc) pswbError('photoshop_no_document', '请先在 Photoshop 打开要处理的文档。');
    var id = request.quickAction, opts = request.options || {};
    if (id === 'undo_last') {
        var hist = pswbHistory();
        if (hist.index <= 1 || !doc.historyStates || hist.index - 2 >= doc.historyStates.length) {
            pswbError('photoshop_no_undo', '当前文档没有可撤销的上一步历史记录。');
        }
        doc.activeHistoryState = doc.historyStates[hist.index - 2];
        return {action:'undo_last', message:'已撤销最近一次 Photoshop 操作。', historyId:pswbHistory().id};
    }
    var labels = {
        contact_shadow:'落地阴影', gradient_scrim:'暗角衬底', dodge_burn:'双曲线光影',
        high_pass_sharpen:'高反差锐化', layout_guides:'三分参考线', frequency_split:'高低频磨皮'
    };
    return pswbMutate(doc, '快捷工坊 · ' + (labels[id] || id), function () {
        var w = doc.width.as('px'), h = doc.height.as('px');
        var active = doc.activeLayer;
        if (id === 'contact_shadow') {
            if (active.typename === 'ArtLayer' && active.isBackgroundLayer) {
                pswbError('photoshop_quick_background', '请选中独立的抠图主体图层（不能是背景层）。');
            }
            var b = pswbAgentAlignmentBounds(active);
            var sw = b[2] - b[0], cx = (b[0] + b[2]) / 2, by = b[3];
            var baseTarget = active.grouped ? (function () {
                var sib = active.parent.layers, idx = 0;
                for (var i = 0; i < sib.length; i++) if (sib[i].id === active.id) { idx = i; break; }
                while (idx < sib.length - 1 && sib[idx].grouped) idx++;
                return sib[idx];
            })() : active;
            var group = baseTarget.parent.layerSets.add();
            group.name = '接触与环境阴影';
            group.move(baseTarget, ElementPlacement.PLACEAFTER);
            var ambW = Math.max(16, Math.round(sw * 1.15)), ambH = Math.max(12, Math.round(sw * 0.16));
            var conW = Math.max(10, Math.round(sw * 0.72)), conH = Math.max(6, Math.round(sw * 0.06));
            var amb = pswbAgentShape(doc, {name:'环境漫射阴影', shape:'ellipse', x:Math.round(cx - ambW / 2), y:Math.round(by - ambH / 2), width:ambW, height:ambH, color:'#000000'});
            amb.move(group, ElementPlacement.INSIDE);
            pswbSelectLayer(amb.id);
            executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
            amb = doc.activeLayer;
            var g1 = new ActionDescriptor(); g1.putUnitDouble(pswbChar('Rds '), pswbChar('#Pxl'), Math.max(8, Math.round(sw * 0.08)));
            executeAction(pswbChar('GsnB'), g1, DialogModes.NO);
            amb.opacity = 32; amb.blendMode = BlendMode.MULTIPLY;
            var con = pswbAgentShape(doc, {name:'紧贴接触阴影', shape:'ellipse', x:Math.round(cx - conW / 2), y:Math.round(by - conH / 2), width:conW, height:conH, color:'#000000'});
            con.move(amb, ElementPlacement.PLACEBEFORE);
            pswbSelectLayer(con.id);
            executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
            con = doc.activeLayer;
            var g2 = new ActionDescriptor(); g2.putUnitDouble(pswbChar('Rds '), pswbChar('#Pxl'), Math.max(3, Math.round(sw * 0.025)));
            executeAction(pswbChar('GsnB'), g2, DialogModes.NO);
            con.opacity = 62; con.blendMode = BlendMode.MULTIPLY;
            pswbSelectLayer(active.id);
            return {action:id, groupId:group.id, message:'已为主体「' + active.name + '」创建接触与环境双层阴影组。'};
        }
        if (id === 'gradient_scrim') {
            var pos = opts.position || 'bottom';
            var gh = Math.max(10, Math.round(h * 0.45));
            var gy = pos === 'top' ? 0 : h - gh;
            var layer = pswbAgentGradient(doc, {
                name: pos === 'top' ? '顶部文字压暗渐变' : '底部文字压暗渐变',
                style:'linear', angle: pos === 'top' ? -90 : 90,
                startColor:'#000000', endColor:'#000000', startOpacity:65, endOpacity:0,
                x:0, y:gy, width:w, height:gh
            });
            return {action:id, layerId:layer.id, message:'已创建「' + layer.name + '」渐变压暗衬底。'};
        }
        if (id === 'dodge_burn') {
            var dbGroup = active.parent.layerSets.add();
            dbGroup.name = '光影重塑 D&B';
            dbGroup.move(active, ElementPlacement.PLACEBEFORE);
            var burn = pswbQuickCurves(doc, 'Burn · 压暗', 98);
            burn.move(dbGroup, ElementPlacement.INSIDE);
            var dodge = pswbQuickCurves(doc, 'Dodge · 提亮', 158);
            dodge.move(burn, ElementPlacement.PLACEBEFORE);
            pswbSelectLayer(dodge.id);
            return {action:id, groupId:dbGroup.id, layerId:dodge.id, message:'已创建双曲线 D&B 光影组（黑蒙版），请用白色柔角画笔涂抹提亮或压暗。'};
        }
        if (id === 'high_pass_sharpen') {
            var backup = null;
            if (pswbSelection(doc)) {
                backup = doc.channels.add();
                doc.selection.store(backup);
                doc.selection.deselect();
            }
            try {
                var stamp = doc.artLayers.add();
                stamp.move(doc.layers[0], ElementPlacement.PLACEBEFORE);
                var mergeDesc = new ActionDescriptor();
                mergeDesc.putBoolean(pswbChar('Dplc'), true);
                executeAction(pswbChar('MrgV'), mergeDesc, DialogModes.NO);
                executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
                var sharp = doc.activeLayer;
                sharp.name = '高反差智能锐化';
                var hp = new ActionDescriptor();
                hp.putUnitDouble(pswbChar('Rds '), pswbChar('#Pxl'), 2.0);
                executeAction(pswbChar('HghP'), hp, DialogModes.NO);
                sharp.blendMode = BlendMode.OVERLAY;
                sharp.opacity = 65;
                return {action:id, layerId:sharp.id, message:'已创建盖印高反差智能锐化层（叠加 65%），可随时双击调整半径。'};
            } finally {
                if (backup) { doc.selection.load(backup); backup.remove(); }
            }
        }
        if (id === 'layout_guides') {
            var xs = [Math.round(w * 0.05), Math.round(w * 0.3333), Math.round(w * 0.6667), Math.round(w * 0.95)];
            var ys = [Math.round(h * 0.05), Math.round(h * 0.3333), Math.round(h * 0.6667), Math.round(h * 0.95)];
            var xi, yi;
            for (xi = 0; xi < xs.length; xi++) doc.guides.add(Direction.VERTICAL, pswbPx(xs[xi]));
            for (yi = 0; yi < ys.length; yi++) doc.guides.add(Direction.HORIZONTAL, pswbPx(ys[yi]));
            return {action:id, guideCount:doc.guides.length, message:'已添加 5% 安全边距与三分构图参考线（共 8 条）。'};
        }
        if (id === 'frequency_split') {
            var sixteen = doc.bitsPerChannel === BitsPerChannelType.SIXTEEN;
            if (doc.mode !== DocumentMode.RGB || (!sixteen && doc.bitsPerChannel !== BitsPerChannelType.EIGHT)) {
                pswbError('photoshop_agent_frequency', '高低频分离需要 RGB 8 位或 16 位文档。');
            }
            if (active.typename !== 'ArtLayer') pswbError('photoshop_agent_frequency', '请先选中需要磨皮或修图的图像图层。');
            var radius = opts.radius || Math.max(2, Math.min(18, Math.round(Math.max(w, h) / 280)));
            var fBackup = null;
            if (pswbSelection(doc)) {
                fBackup = doc.channels.add();
                doc.selection.store(fBackup);
                doc.selection.deselect();
            }
            try {
                doc.activeChannels = doc.componentChannels;
                var fGroup = active.parent.layerSets.add();
                fGroup.move(active, ElementPlacement.PLACEBEFORE);
                fGroup.name = active.name + ' · 高低频';
                fGroup.blendMode = active.blendMode;
                var renderGroup = fGroup.layerSets.add();
                var dup = active.duplicate(renderGroup, ElementPlacement.INSIDE);
                dup.visible = true;
                if (dup.grouped) dup.grouped = false;
                dup.blendMode = BlendMode.NORMAL;
                var low = renderGroup.merge();
                pswbFrequencyGroupMask(doc, fGroup, low);
                low.name = '低频 · 色调';
                var high = low.duplicate(low, ElementPlacement.PLACEBEFORE);
                high.name = '高频 · 亮纹理（添加）';
                pswbSelectLayer(low.id);
                doc.activeChannels = doc.componentChannels;
                low.applyGaussianBlur(radius);
                // Split the signed residual into positive and negative channels.
                // They retain single-level detail that a 50%-gray residual rounds off.
                var dark = low.duplicate(low, ElementPlacement.PLACEBEFORE);
                dark.name = '高频 · 暗纹理（减去）';
                pswbSelectLayer(dark.id);
                pswbQuickSubtract(high.id);
                dark.blendMode = BlendMode.SUBTRACT;
                pswbSelectLayer(high.id);
                pswbQuickSubtract(low.id);
                high.blendMode = BlendMode.LINEARDODGE;
                if (active.grouped) {
                    // Photoshop cannot clip a layer set to this base. Keep its
                    // three editable layers inside a clipped Smart Object.
                    pswbSelectLayer(fGroup.id);
                    fGroup.blendMode = BlendMode.NORMAL;
                    executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
                    var clippedFrequency = doc.activeLayer;
                    clippedFrequency.blendMode = active.blendMode;
                    clippedFrequency.grouped = true;
                    clippedFrequency.visible = active.visible;
                    active.visible = false;
                    return {action:id, smartObjectId:clippedFrequency.id, radius:radius,
                        message:'已保留原剪贴关系。双击高低频智能对象可调整低频色调、亮纹理和暗纹理。'};
                }
                fGroup.visible = active.visible;
                if (!active.isBackgroundLayer) active.visible = false;
                pswbSelectLayer(high.id);
                return {action:id, groupId:fGroup.id, lowLayerId:low.id, highLayerId:high.id, darkDetailLayerId:dark.id, radius:radius,
                    message:'已建立高低频组（半径 ' + radius + ' px），可分别调整低频色调、亮纹理和暗纹理。'};
            } finally {
                if (fBackup) { doc.selection.load(fBackup); fBackup.remove(); }
            }
        }
        pswbError('photoshop_unsupported_action', '未知快捷操作：' + id);
    });
}
function pswbAgentReceipt(doc, steps) {
    var out = {documentId:doc.id, name:doc.name, activeLayerId:doc.activeLayer.id, historyId:pswbHistory().id, steps:steps};
    try { if (doc.width && doc.height) { out.width = doc.width.as('px'); out.height = doc.height.as('px'); } } catch (ignoredDims) {}
    return out;
}
function pswbAgentImportReceipt(doc,result) {
    try {
        result.documentId = doc.id;
        result.activeLayerId = doc.activeLayer.id;
        result.historyId = pswbHistory().id;
        return result;
    } catch (error) { error.uncertain = true; throw error; }
}
function pswbAgentApply(doc, request) {
    pswbAgentCheck(doc,request.target);
    var first = request.steps[0];
    if (first.name === 'create_document') {
        var args = first.arguments, created = null;
        try {
            created = app.documents.add(pswbPx(args.width),pswbPx(args.height),args.resolution || 72,args.name,
                NewDocumentMode.RGB,args.background === 'transparent' ? DocumentFill.TRANSPARENT : DocumentFill.WHITE);
            return pswbAgentReceipt(created,[{name:first.name,layerId:created.activeLayer.id,layerName:created.activeLayer.name}]);
        } catch (error) {
            if (created) {
                try { created.close(SaveOptions.DONOTSAVECHANGES); }
                catch (closeError) { error.uncertain = true; }
            }
            throw error;
        }
    }
    if (!doc) pswbError('photoshop_no_document','请先新建或打开 Photoshop 文档。');
    var changes = pswbMutate(doc,'设计 Agent · ' + first.name,function () {
        var results = [];
        for (var i = 0; i < request.steps.length; i++) results.push(pswbAgentStep(doc,request.steps[i],request));
        return results;
    });
    try { return pswbAgentReceipt(doc,changes); }
    catch (receiptError) { receiptError.uncertain = true; throw receiptError; }
}
function pswbRun(request) {
    var prior = null, ruler, type, dialogs;
    try {
        var major = parseInt(app.version, 10);
        if (major !== request.expectedMajor) {
            pswbError('photoshop_version', '连接的 Photoshop 版本与面板目标不同。当前版本为 ' + app.version + '。');
        }
        if (app.documents.length) prior = app.activeDocument;
        if (request.action === 'status') {
            return pswbJson({ ok: true, value: { version: String(app.version), document: prior ? pswbDocumentInfo(prior) : null,
                hasSelection: prior ? !!pswbSelection(prior) : false } });
        }
        if (request.action === 'chooseFolder') {
            app.bringToFront();
            var folder = Folder.selectDialog('选择生成图片的保存文件夹');
            return pswbJson({ ok: true, value: { folder: folder ? folder.fsName : null } });
        }
        if (request.action === 'editPrompt') {
            return pswbJson({ ok: true, value: { text: pswbEditPrompt(request.text) } });
        }
        if (request.action === 'listFonts') {
            return pswbJson({ ok: true, value: pswbListFonts(request) });
        }
        ruler = app.preferences.rulerUnits;
        type = app.preferences.typeUnits;
        dialogs = app.displayDialogs;
        app.preferences.rulerUnits = Units.PIXELS;
        app.preferences.typeUnits = TypeUnits.POINTS;
        app.displayDialogs = DialogModes.NO;

        var result;
        if (request.action === 'agentInspect') {
            result = pswbAgentInspect(prior,request);
        } else if (request.action === 'agentApply') {
            result = pswbAgentApply(prior,request);
            if (request.steps[0].name === 'create_document') prior = null;
        } else if (request.action === 'quickAction') {
            if (!request.target) pswbError('photoshop_missing_host', '请先读取要执行快捷操作的画布。');
            pswbAgentCheck(prior, request.target);
            result = pswbQuickAction(prior, request);
        } else if (request.action === 'exportDocument') {
            result = pswbExportDocument(prior, request);
        } else if (request.action === 'splitRepairPreview') {
            result = pswbSplitRepairPreview(request);
        } else if (request.action === 'seriesTarget') {
            pswbAgentCheck(prior,request.target);
            result = pswbSeriesTarget(prior);
        } else if (request.action === 'seriesPlace') {
            result = pswbSeriesPlace(request);
            if (!request.destination) prior = null;
        } else if (request.action === 'verifyLayeredCopy' || request.action === 'patchLayeredCopy') {
            var destination=pswbLayeredDocument(request.pinnedDocument);
            app.activeDocument=destination;
            var groups=pswbLayeredGroups(destination,request.copy);
            result=request.action === 'verifyLayeredCopy' ? {documentId:destination.id} :
                pswbMutate(destination,'图像工作台 · 补做图层',function () {return pswbPatchLayeredCopy(destination,request,groups);});
        } else if (request.action === 'placeSavedOutput') {
            pswbAgentCheck(prior,request.target);
            var dims=pswbCanvas(prior);
            request.bounds=[0,0,dims[0],dims[1]];
            request.fit='contain';
            result=pswbMutate(prior,'图像工作台 · 置入已生成图片',function(){return pswbApply(prior,request);});
        } else if (request.action === 'open') {
            if (request.target) pswbAgentCheck(prior,request.target);
            result = pswbOpenResult(request);
            prior = null;
            if (request.target) pswbAgentImportReceipt(app.activeDocument,result);
        } else {
            if (request.target) pswbAgentCheck(prior,request.target);
            var doc = pswbDocument(request.pinnedDocument);
            app.activeDocument = doc;
            if (request.action === 'capture') {
                result = pswbCapture(doc, request);
            } else if (request.action === 'apply') {
                pswbCheckSource(doc, request);
                result = pswbMutate(doc, '图像工作台 · 放回图像', function () { return pswbApply(doc, request); });
                if (request.target) pswbAgentImportReceipt(doc,result);
            } else if (request.action === 'split') {
                pswbCheckSource(doc, request);
                if (request.mode === 'layered') {
                    result = pswbLayeredCopy(doc, request);
                    prior = null;
                } else if (request.mode === 'native' || request.mode === 'regions' || request.mode === 'semantic') {
                    result = pswbSplitCopy(doc, request);
                    prior = null;
                } else {
                    result = pswbMutate(doc, '图像工作台 · 拆分图层', function () { return pswbSplit(doc, request); });
                }
            } else if (request.action === 'cutout') {
                pswbCheckSource(doc, request);
                result = pswbCutoutSelection(doc,request);
            } else {
                pswbError('photoshop_unsupported_action', '工作台请求了未知操作。');
            }
        }
        return pswbJson({ ok: true, value: result });
    } catch (error) {
        return pswbJson({ ok: false, code: error.code || 'photoshop_native_error',
            error: String(error.message || error), uncertain: !!error.uncertain, rolledBack: !!error.rolledBack });
    } finally {
        try { if (ruler !== undefined) app.preferences.rulerUnits = ruler; } catch (rulerError) {}
        try { if (type !== undefined) app.preferences.typeUnits = type; } catch (typeError) {}
        try { if (dialogs !== undefined) app.displayDialogs = dialogs; } catch (dialogError) {}
        try { if (prior) app.activeDocument = prior; } catch (documentError) {}
    }
}

import {expect} from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import {Config} from '../../../../src/common/config/private/Config';
import {ProjectPath} from '../../../../src/backend/ProjectPath';
import {ObjectManagers} from '../../../../src/backend/model/ObjectManagers';
import {SQLConnection} from '../../../../src/backend/model/database/SQLConnection';
import {MetadataLoader} from '../../../../src/backend/model/fileaccess/MetadataLoader';
import {DiskManager} from '../../../../src/backend/model/fileaccess/DiskManager';
import {PhotoProcessing} from '../../../../src/backend/model/fileaccess/fileprocessing/PhotoProcessing';
import {ThumbnailSourceType} from '../../../../src/backend/model/fileaccess/PhotoWorker';
import {ExtensionInstaller} from '../../../../src/backend/model/extension/install/ExtensionInstaller';
import {UserStateManager} from '../../../../src/backend/model/database/UserStateManager';
import * as http from 'node:http';
import express from 'express';
import {GalleryRouter} from '../../../../src/backend/routes/GalleryRouter';
import {UserStateRouter} from '../../../../src/backend/routes/UserStateRouter';
import {ErrorRouter} from '../../../../src/backend/routes/ErrorRouter';
import {MediaDTO} from '../../../../src/common/entities/MediaDTO';
import {ContentWrapperUtils, PackedContentWrapper} from '../../../../src/common/entities/ContentWrapper';

const encodeMediaRelPath = (relPath: string): string =>
  encodeURI(relPath)
    .replace(/#/g, '%23')
    .replace(/\$/g, '%24')
    .replace(/\?/g, '%3F');

describe('NAS Custom Features (P0/P1/P2)', function () {
  this.timeout(30000);

  let tmpRoot: string;
  let imgDir: string;
  let dbDir: string;
  let tmpThumbDir: string;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg2-nas-test-'));
    imgDir = path.join(tmpRoot, 'images');
    dbDir = path.join(tmpRoot, 'db');
    tmpThumbDir = path.join(tmpRoot, 'tmp');
    fs.mkdirSync(imgDir, {recursive: true});
    fs.mkdirSync(dbDir, {recursive: true});
    fs.mkdirSync(tmpThumbDir, {recursive: true});

    Config.Users.authenticationRequired = false;
    Config.Media.folder = imgDir;
    Config.Database.dbFolder = dbDir;
    Config.Media.tempFolder = tmpThumbDir;
    Config.Media.Video.enabled = false;
    Config.Map.enabled = false;
    Config.Faces.enabled = false;
    Config.Media.Photo.thumbnailSizes = [280];
    Config.Indexing.fastPhotoScan = true;

    ProjectPath.reset();
    PhotoProcessing.init();
    await ObjectManagers.getInstance().init();
  });

  after(async () => {
    await ObjectManagers.reset();
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  });

  it('fastPhotoScan reads JPEG dimensions & orientation and excludes AppleDouble ._*.jpg + handles special chars %#[]()', async () => {
    const specialSet = path.join(imgDir, 'sets', 'StudioA', '[StudioA] #94 Sample 120% 测试集 & (Demo)+1');
    fs.mkdirSync(specialSet, {recursive: true});

    const p1 = path.join(specialSet, '001.jpg');
    const p2 = path.join(specialSet, 'Copy #1 of 120%.jpg');
    const junk = path.join(specialSet, '._001.jpg');

    await sharp({create: {width: 400, height: 600, channels: 3, background: {r: 200, g: 50, b: 80}}})
      .jpeg({quality: 85})
      .toFile(p1);
    await sharp({create: {width: 800, height: 500, channels: 3, background: {r: 40, g: 120, b: 220}}})
      .jpeg({quality: 85})
      .toFile(p2);
    // Fake AppleDouble junk file ending with .jpg
    fs.writeFileSync(junk, Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02]));

    const m1 = await MetadataLoader.loadPhotoMetadata(p1);
    expect(m1.size).to.deep.equal({width: 400, height: 600});
    expect(m1.fileSize).to.be.greaterThan(0);

    const scanned = await DiskManager.scanDirectory('sets/StudioA/[StudioA] #94 Sample 120% 测试集 & (Demo)+1');
    const names = scanned.media.map(m => m.name).sort();
    expect(names).to.deep.equal(['001.jpg', 'Copy #1 of 120%.jpg']);
  });

  it('UserStateManager persists favorites, ratings, history & custom cover across main SQLite reset', async () => {
    const usm = ObjectManagers.getInstance().UserStateManager;
    const relDir = 'sets/StudioA/[StudioA] #94 Sample 120% 测试集 & (Demo)+1';
    const relMedia = relDir + '/001.jpg';

    await usm.updateDirState({relPath: relDir, favorite: true, rating: 5, customCoverName: 'Copy #1 of 120%.jpg'});
    usm.recordDirView(relDir);
    usm.updateMediaState({relPath: relMedia, favorite: true, rating: 4});

    // Simulate full main gallery DB reset (e.g. DataStructureVersion bump or Gallery Reset)
    await ObjectManagers.getInstance().IndexingManager.resetDB();

    const dirState = usm.getDirState(relDir);
    expect(dirState).to.not.equal(null);
    expect(dirState!.favorite).to.equal(true);
    expect(dirState!.rating).to.equal(5);
    expect(dirState!.viewCount).to.equal(1);
    expect(dirState!.customCoverName).to.equal('Copy #1 of 120%.jpg');

    const batch = usm.getBatch([relDir], [relMedia]);
    expect(batch.media[relMedia]?.favorite).to.equal(true);
    expect(batch.media[relMedia]?.rating).to.equal(4);
    expect(UserStateManager.normalizeRelPath('./' + relDir + '/')).to.equal(relDir);
  });

  it('ThumbnailCacheManager LRU evicts coldest inner thumbnails while strictly protecting covers', async () => {
    const setDir = path.join(imgDir, 'sets', 'AgencyA', 'Set01');
    fs.mkdirSync(setDir, {recursive: true});

    const coverSrc = path.join(setDir, '001.jpg');
    const inner1 = path.join(setDir, '002.jpg');
    const inner2 = path.join(setDir, '003.jpg');

    for (const [fp, col] of [
      [coverSrc, {r: 220, g: 40, b: 40}],
      [inner1, {r: 40, g: 220, b: 40}],
      [inner2, {r: 40, g: 40, b: 220}],
    ] as const) {
      await sharp({create: {width: 600, height: 800, channels: 3, background: col}})
        .jpeg({quality: 90})
        .toFile(fp);
    }

    // Index and pin 001.jpg as custom cover (protected!)
    await ObjectManagers.getInstance().IndexingManager.indexDirectory('sets/AgencyA/Set01', true);
    await ObjectManagers.getInstance().UserStateManager.updateDirState({
      relPath: 'sets/AgencyA/Set01',
      customCoverName: '001.jpg',
    });

    const thCover = await PhotoProcessing.generateThumbnail(coverSrc, 280, ThumbnailSourceType.Photo, false);
    const thInner1 = await PhotoProcessing.generateThumbnail(inner1, 280, ThumbnailSourceType.Photo, false);
    const thInner2 = await PhotoProcessing.generateThumbnail(inner2, 280, ThumbnailSourceType.Photo, false);

    expect(fs.existsSync(thCover)).to.equal(true);
    expect(fs.existsSync(thInner1)).to.equal(true);
    expect(fs.existsSync(thInner2)).to.equal(true);

    // Force eviction to targetBytes = 0 -> must delete inner1 & inner2, MUST preserve cover!
    const tcm = ObjectManagers.getInstance().ThumbnailCacheManager;
    const res = await tcm.evictIfNeeded(0);
    expect(res.evictedCount).to.equal(2);
    expect(fs.existsSync(thCover), 'Protected directory cover must never be evicted').to.equal(true);
    expect(fs.existsSync(thInner1), 'Cold inner thumbnail should be evicted').to.equal(false);
    expect(fs.existsSync(thInner2), 'Cold inner thumbnail should be evicted').to.equal(false);
  });

  it('hard-blocks SmartSearch AI / ONNX extensions from downloading', async () => {
    const installer = new ExtensionInstaller();
    let failed = false;
    try {
      await installer.download('smart-search');
    } catch (e) {
      failed = String(e).includes('blocked');
    }
    expect(failed).to.equal(true);
    expect(await SQLConnection.getConnection()).to.not.equal(null);
  });

  it('HTTP end-to-end serves directories, 280px WebP thumbnails, and originals containing %#&+[]() and CJK', async () => {
    const relDir = 'sets/StudioA/[StudioA] #94 Sample 120% 测试集 & (Demo)+1';
    for (const d of ['/', 'sets', 'sets/StudioA', relDir]) {
      await ObjectManagers.getInstance().IndexingManager.indexDirectory(d, true);
    }
    // Warm projected cache via listDirectory so cover/mediaCount are populated
    const session = await ObjectManagers.getInstance().SessionManager.buildContext(
      ObjectManagers.getInstance().UserManager.getUnAuthenticatedUser()
    );
    await ObjectManagers.getInstance().GalleryManager.listDirectory(session, relDir);
    await ObjectManagers.getInstance().GalleryManager.listDirectory(session, 'sets');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      // Minimal session object when authenticationRequired === false
      (req as unknown as {session: Record<string, unknown>}).session = {};
      next();
    });
    GalleryRouter.route(app);
    UserStateRouter.route(app);
    ErrorRouter.route(app);

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as {port: number}).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Directory listing via encodeURIComponent(relDir)
      const listRes = await fetch(`${base}${Config.Server.apiPath}/gallery/content/${encodeURIComponent(relDir)}`);
      expect(listRes.status).to.equal(200);
      const listJson = await listRes.json() as {result?: PackedContentWrapper};
      const unpacked = ContentWrapperUtils.unpack(listJson.result ?? null);
      const media = unpacked?.directory?.media ?? [];
      expect(media.map(m => m.name).sort()).to.deep.equal(['001.jpg', 'Copy #1 of 120%.jpg']);

      // 2. Thumbnail + original image fetch using exact MediaIcon URL encoding
      for (const m of media) {
        const encoded = encodeMediaRelPath(`${relDir}/${m.name}`);
        const origUrl = `${base}${Config.Server.apiPath}/gallery/content/${encoded}`;
        const thumbUrl = `${base}${Config.Server.apiPath}/gallery/content/${encoded}/280`;

        const rOrig = await fetch(origUrl);
        expect(rOrig.status, `Original fetch failed for ${m.name}: ${origUrl}`).to.equal(200);
        expect(Number(rOrig.headers.get('content-length'))).to.be.greaterThan(100);

        const rThumb = await fetch(thumbUrl);
        expect(rThumb.status, `Thumbnail fetch failed for ${m.name}: ${thumbUrl}`).to.equal(200);
        expect(rThumb.headers.get('content-type') || '').to.include('image/webp');
      }

      // 3. Agencies, Home & Random Discover APIs
      const agRes = await fetch(`${base}${Config.Server.apiPath}/discover/agencies`);
      expect(agRes.status).to.equal(200);
      const agJson = await agRes.json() as {result?: Array<{name: string}>};
      expect(agJson.result?.some(a => a.name === 'StudioA')).to.equal(true);

      const homeRes = await fetch(`${base}${Config.Server.apiPath}/discover/home`);
      expect(homeRes.status).to.equal(200);
      const homeJson = await homeRes.json() as {result?: {stats?: {totalPhotos: number}}};
      expect(homeJson.result?.stats?.totalPhotos).to.be.greaterThan(0);

      const randRes = await fetch(`${base}${Config.Server.apiPath}/discover/random-sets?limit=4`);
      expect(randRes.status).to.equal(200);
      const randJson = await randRes.json() as {result?: Array<{relPath: string}>};
      expect(randJson.result?.length).to.be.greaterThan(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

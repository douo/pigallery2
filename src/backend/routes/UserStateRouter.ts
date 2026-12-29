import {Express, NextFunction, Request, Response} from 'express';
import {Config} from '../../common/config/private/Config';
import {AuthenticationMWs} from '../middlewares/user/AuthenticationMWs';
import {RenderingMWs} from '../middlewares/RenderingMWs';
import {UserRoles} from '../../common/entities/UserDTO';
import {ObjectManagers} from '../model/ObjectManagers';
import {RequestSession} from '../middlewares/RequestSession';
import {ErrorCodes, ErrorDTO} from '../../common/entities/Error';
import {ThumbnailGeneratorMWs} from '../middlewares/thumbnail/ThumbnailGeneratorMWs';

export class UserStateRouter {
  public static route(app: Express): void {
    const api = Config.Server.apiPath;

    // Batch fetch directory & media user states
    app.post(
      api + '/user-state/batch',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      (req: Request, res: Response, next: NextFunction) => {
        try {
          const body = (req.body ?? {}) as { dirs?: string[]; media?: string[] };
          const dirs = Array.isArray(body.dirs) ? body.dirs.filter((v): v is string => typeof v === 'string') : [];
          const media = Array.isArray(body.media) ? body.media.filter((v): v is string => typeof v === 'string') : [];
          req.resultPipe = ObjectManagers.getInstance().UserStateManager.getBatch(dirs, media);
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load user states', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Update directory state (favorite / rating / pinned / hidden / customCoverName)
    app.put(
      api + '/user-state/dir',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const body = (req.body ?? {}) as {
            relPath?: string;
            favorite?: boolean;
            rating?: number;
            pinned?: boolean;
            hidden?: boolean;
            customCoverName?: string | null;
          };
          if (typeof body.relPath !== 'string' || body.relPath.trim() === '') {
            return next(new ErrorDTO(ErrorCodes.INPUT_ERROR, 'relPath is required'));
          }
          req.resultPipe = await ObjectManagers.getInstance().UserStateManager.updateDirState({
            relPath: body.relPath,
            favorite: body.favorite,
            rating: body.rating,
            pinned: body.pinned,
            hidden: body.hidden,
            customCoverName: body.customCoverName,
          });
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to update directory state', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Record viewing a directory/set
    app.post(
      api + '/user-state/dir/view',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      (req: Request, res: Response, next: NextFunction) => {
        try {
          const body = (req.body ?? {}) as { relPath?: string };
          if (typeof body.relPath !== 'string' || body.relPath.trim() === '') {
            return next(new ErrorDTO(ErrorCodes.INPUT_ERROR, 'relPath is required'));
          }
          req.resultPipe = ObjectManagers.getInstance().UserStateManager.recordDirView(body.relPath);
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to record view', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Update single photo state (favorite / rating)
    app.put(
      api + '/user-state/media',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      (req: Request, res: Response, next: NextFunction) => {
        try {
          const body = (req.body ?? {}) as { relPath?: string; favorite?: boolean; rating?: number };
          if (typeof body.relPath !== 'string' || body.relPath.trim() === '') {
            return next(new ErrorDTO(ErrorCodes.INPUT_ERROR, 'relPath is required'));
          }
          req.resultPipe = ObjectManagers.getInstance().UserStateManager.updateMediaState({
            relPath: body.relPath,
            favorite: body.favorite,
            rating: body.rating,
          });
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to update media state', err));
        }
      },
      RenderingMWs.renderResult
    );

    // List favorites (sets or media)
    app.get(
      api + '/user-state/favorites',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const type = req.query['type'] === 'media' ? 'media' : 'sets';
          const limit = Math.min(500, Math.max(1, parseInt(String(req.query['limit'] ?? '200'), 10) || 200));
          const offset = Math.max(0, parseInt(String(req.query['offset'] ?? '0'), 10) || 0);
          const session = RequestSession.getContext(req);
          if (type === 'media') {
            const favMedia = await ObjectManagers.getInstance().UserStateManager.getFavoriteMedia(session, limit, offset);
            // Attach missingThumbnails info so grid tiles know thumbnail status
            if (favMedia.media.length > 0) {
              await ThumbnailGeneratorMWs.addThInfoToMediaList(favMedia.media);
            }
            req.resultPipe = favMedia;
          } else {
            req.resultPipe = await ObjectManagers.getInstance().UserStateManager.getFavoriteSets(session, limit, offset);
          }
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load favorites', err));
        }
      },
      RenderingMWs.renderResult
    );

    // List recently viewed sets
    app.get(
      api + '/user-state/history',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const limit = Math.min(200, Math.max(1, parseInt(String(req.query['limit'] ?? '100'), 10) || 100));
          const session = RequestSession.getContext(req);
          req.resultPipe = await ObjectManagers.getInstance().UserStateManager.getRecentlyViewedSets(session, limit);
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load view history', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Agencies sidebar / wall
    app.get(
      api + '/discover/agencies',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const session = RequestSession.getContext(req);
          req.resultPipe = await ObjectManagers.getInstance().UserStateManager.getAgencies(session);
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load agencies', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Random sets discovery wall
    app.get(
      api + '/discover/random-sets',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const session = RequestSession.getContext(req);
          const scope = typeof req.query['scope'] === 'string' ? req.query['scope'] : undefined;
          const unviewedOnly = req.query['unviewedOnly'] === '1' || req.query['unviewedOnly'] === 'true';
          const favoriteOnly = req.query['favoriteOnly'] === '1' || req.query['favoriteOnly'] === 'true';
          const minRating = parseInt(String(req.query['minRating'] ?? '0'), 10) || 0;
          const limit = Math.min(60, Math.max(1, parseInt(String(req.query['limit'] ?? '24'), 10) || 24));
          req.resultPipe = await ObjectManagers.getInstance().UserStateManager.getRandomSets(session, {
            scope,
            unviewedOnly,
            favoriteOnly,
            minRating,
            limit,
          });
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load random sets', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Single random set jump ("Feeling Lucky")
    app.get(
      api + '/discover/random-one',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const session = RequestSession.getContext(req);
          const scope = typeof req.query['scope'] === 'string' ? req.query['scope'] : undefined;
          const unviewedOnly = req.query['unviewedOnly'] === '1' || req.query['unviewedOnly'] === 'true';
          const sets = await ObjectManagers.getInstance().UserStateManager.getRandomSets(session, {
            scope,
            unviewedOnly,
            limit: 1,
          });
          req.resultPipe = sets[0] ?? null;
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to pick random set', err));
        }
      },
      RenderingMWs.renderResult
    );

    // Stash-style Home Dashboard aggregate
    app.get(
      api + '/discover/home',
      AuthenticationMWs.authenticate,
      AuthenticationMWs.authorise(UserRoles.User),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const session = RequestSession.getContext(req);
          req.resultPipe = await ObjectManagers.getInstance().UserStateManager.getHomeDashboard(session);
          return next();
        } catch (err) {
          return next(new ErrorDTO(ErrorCodes.GENERAL_ERROR, 'Failed to load home dashboard', err));
        }
      },
      RenderingMWs.renderResult
    );
  }
}

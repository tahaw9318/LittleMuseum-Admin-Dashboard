import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import admin from 'firebase-admin';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '1mb' }));

function requireEnv(name) {
  const value = process.env[name];
  if (!value || value === 'replace_me') throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

let firebaseReady = false;
let firestore;
let supabase;

function initializeServices() {
  if (firebaseReady) return;
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  const serviceAccountRaw = serviceAccountPath
    ? readFileSync(path.resolve(__dirname, serviceAccountPath), 'utf8')
    : requireEnv('FIREBASE_SERVICE_ACCOUNT_JSON');
  const serviceAccount = JSON.parse(serviceAccountRaw);
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
  firestore = admin.firestore();
  supabase = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  firebaseReady = true;
}

async function authenticateAdmin(req, res, next) {
  try {
    initializeServices();
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Please sign in.' });
    const decoded = await admin.auth().verifyIdToken(match[1]);
    const adminDoc = await firestore.collection('admins').doc(decoded.uid).get();
    if (!adminDoc.exists || adminDoc.data()?.enabled === false) {
      return res.status(403).json({ error: 'This account is not authorized as a LittleMuseum administrator.' });
    }
    req.adminUser = { uid: decoded.uid, email: decoded.email || '' };
    next();
  } catch (error) {
    console.error('Admin authentication failed:', error.message);
    res.status(401).json({ error: 'Admin authentication failed. Check your sign-in and server configuration.' });
  }
}

function toIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000).toISOString();
  return null;
}

function safeRoom(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function photoList(exhibit) {
  if (Array.isArray(exhibit.photos)) return exhibit.photos;
  if (typeof exhibit.image === 'string' && exhibit.image) return [{ uri: exhibit.image }];
  return [];
}

function normalizeExhibit(docSnap) {
  const data = docSnap.data() || {};
  const userId = docSnap.ref.parent.parent?.id || data.ownerUid || '';
  const photos = photoList(data);
  return {
    id: docSnap.id,
    userId,
    title: typeof data.title === 'string' ? data.title : 'Untitled memory',
    story: typeof data.story === 'string' ? data.story : '',
    whyItMatters: typeof data.whyItMatters === 'string' ? data.whyItMatters : '',
    eventDate: typeof data.eventDate === 'string' ? data.eventDate : (typeof data.date === 'string' ? data.date : ''),
    room: safeRoom(data.room) || safeRoom(data.roomName) || 'Unsorted',
    category: typeof data.category === 'string' ? data.category : 'Uncategorized',
    theme: typeof data.theme === 'string' ? data.theme : (typeof data.themeId === 'string' ? data.themeId : ''),
    tags: Array.isArray(data.tags) ? data.tags.filter(x => typeof x === 'string') : [],
    locationLabel: typeof data.locationLabel === 'string' ? data.locationLabel : '',
    photos: photos.map((photo, index) => {
      if (typeof photo === 'string') {
        const isUrl = /^https?:\/\//i.test(photo) || /^(file|content|data):/i.test(photo);
        return { id: `photo-${index}`, storagePath: isUrl ? '' : photo, uri: isUrl ? photo : '', fileName: '' };
      }
      return {
        id: typeof photo?.id === 'string' ? photo.id : `photo-${index}`,
        storagePath: typeof photo?.storagePath === 'string' ? photo.storagePath : '',
        uri: typeof photo?.uri === 'string' ? photo.uri : '',
        fileName: typeof photo?.fileName === 'string' ? photo.fileName : '',
      };
    }),
    coverPhotoId: typeof data.coverPhotoId === 'string' ? data.coverPhotoId : '',
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

async function signStoragePath(storagePath) {
  if (!storagePath || storagePath.includes('..') || storagePath.includes('://')) return null;
  const { data, error } = await supabase.storage.from('museum-photos').createSignedUrl(storagePath, 60 * 30);
  if (error) {
    console.warn('Could not sign a museum image:', error.message);
    return null;
  }
  return data?.signedUrl || null;
}

async function enrichExhibitImages(exhibits) {
  const jobs = [];
  for (const exhibit of exhibits) {
    for (const photo of exhibit.photos) {
      if (photo.storagePath) {
        jobs.push((async () => { photo.signedUrl = await signStoragePath(photo.storagePath); })());
      } else if (/^https?:\/\//i.test(photo.uri)) {
        photo.signedUrl = photo.uri;
      } else {
        photo.signedUrl = null;
      }
    }
  }
  // Keep signed URL requests bounded so opening a large account does not flood Storage.
  for (let i = 0; i < jobs.length; i += 8) await Promise.all(jobs.slice(i, i + 8));
  return exhibits;
}

async function listAllAuthUsers() {
  const result = [];
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    result.push(...page.users);
    pageToken = page.pageToken;
  } while (pageToken);
  return result;
}

async function loadAllData() {
  const [userSnapshot, exhibitSnapshot, authUsers] = await Promise.all([
    firestore.collection('users').get(),
    firestore.collectionGroup('exhibits').get(),
    listAllAuthUsers(),
  ]);

  const authByUid = new Map(authUsers.map(user => [user.uid, user]));
  const profiles = new Map(userSnapshot.docs.map(docSnap => [docSnap.id, docSnap.data() || {}]));
  const allUids = new Set([...authByUid.keys(), ...profiles.keys()]);
  const users = [...allUids].map(uid => {
    const authUser = authByUid.get(uid);
    const data = profiles.get(uid) || {};
    return {
      uid,
      displayName: (typeof data.displayName === 'string' && data.displayName) || authUser?.displayName || 'Museum member',
      email: (typeof data.email === 'string' && data.email) || authUser?.email || '',
      profilePhotoPath: typeof data.profilePhotoPath === 'string' ? data.profilePhotoPath : '',
      createdAt: toIso(data.createdAt) || (authUser?.metadata?.creationTime ? new Date(authUser.metadata.creationTime).toISOString() : null),
      updatedAt: toIso(data.updatedAt),
      lastSignInAt: authUser?.metadata?.lastSignInTime ? new Date(authUser.metadata.lastSignInTime).toISOString() : null,
      emailVerified: Boolean(authUser?.emailVerified),
      disabled: Boolean(authUser?.disabled),
    };
  });

  const exhibits = exhibitSnapshot.docs.map(normalizeExhibit).filter(item => item.userId);
  const byUser = new Map(users.map(user => [user.uid, { exhibits: 0, rooms: new Set(), photos: 0, latestActivity: user.lastSignInAt }]));
  const activity = [];

  for (const user of users) {
    if (user.lastSignInAt) activity.push({
      id: `${user.uid}-last-sign-in`, userId: user.uid, exhibitId: '',
      type: 'signed_in', title: 'Latest account sign-in', room: '', at: user.lastSignInAt,
    });
  }

  for (const exhibit of exhibits) {
    const stats = byUser.get(exhibit.userId);
    if (stats) {
      stats.exhibits += 1;
      stats.rooms.add(exhibit.room || 'Unsorted');
      stats.photos += exhibit.photos.length;
      const latest = exhibit.updatedAt || exhibit.createdAt;
      if (latest && (!stats.latestActivity || latest > stats.latestActivity)) stats.latestActivity = latest;
    }
    if (exhibit.createdAt) activity.push({
      id: `${exhibit.id}-created`, userId: exhibit.userId, exhibitId: exhibit.id,
      type: 'created', title: exhibit.title, room: exhibit.room, at: exhibit.createdAt,
    });
    if (exhibit.updatedAt && exhibit.updatedAt !== exhibit.createdAt) activity.push({
      id: `${exhibit.id}-updated`, userId: exhibit.userId, exhibitId: exhibit.id,
      type: 'updated', title: exhibit.title, room: exhibit.room, at: exhibit.updatedAt,
    });
  }

  const enrichedUsers = users.map(user => {
    const stats = byUser.get(user.uid) || { exhibits: 0, rooms: new Set(), photos: 0, latestActivity: user.lastSignInAt };
    return { ...user, exhibitCount: stats.exhibits, roomCount: stats.rooms.size, photoCount: stats.photos, latestActivity: stats.latestActivity };
  }).sort((a, b) => (b.latestActivity || b.createdAt || '').localeCompare(a.latestActivity || a.createdAt || ''));

  activity.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  const roomSet = new Set();
  exhibits.forEach(item => roomSet.add(`${item.userId}::${item.room || 'Unsorted'}`));
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      users: users.length,
      exhibits: exhibits.length,
      rooms: roomSet.size,
      photos: exhibits.reduce((sum, item) => sum + item.photos.length, 0),
    },
    users: enrichedUsers,
    activity: activity.slice(0, 100),
  };
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'LittleMuseum Admin API' }));
app.get('/api/me', authenticateAdmin, (req, res) => res.json({ uid: req.adminUser.uid, email: req.adminUser.email }));

app.get('/api/overview', authenticateAdmin, async (_req, res) => {
  try {
    const data = await loadAllData();
    res.json(data);
  } catch (error) {
    console.error('Overview failed:', error);
    res.status(500).json({ error: 'Could not load the museum overview. Check Firestore indexes, permissions, and server credentials.' });
  }
});

app.get('/api/users/:uid', authenticateAdmin, async (req, res) => {
  try {
    const uid = req.params.uid;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return res.status(400).json({ error: 'Invalid user ID.' });
    const [profileSnap, exhibitsSnap, authUser] = await Promise.all([
      firestore.collection('users').doc(uid).get(),
      firestore.collection('users').doc(uid).collection('exhibits').get(),
      admin.auth().getUser(uid).catch(() => null),
    ]);
    if (!profileSnap.exists && !authUser) return res.status(404).json({ error: 'User account not found.' });
    const profile = profileSnap.data() || {};
    const exhibits = await enrichExhibitImages(exhibitsSnap.docs.map(normalizeExhibit).sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')));
    let profilePhotoUrl = null;
    if (typeof profile.profilePhotoPath === 'string' && profile.profilePhotoPath) profilePhotoUrl = await signStoragePath(profile.profilePhotoPath);
    const rooms = [...new Set(exhibits.map(item => item.room || 'Unsorted'))].sort((a, b) => a.localeCompare(b));
    res.json({
      user: {
        uid, displayName: profile.displayName || authUser?.displayName || 'Museum member', email: profile.email || authUser?.email || '',
        profilePhotoPath: profile.profilePhotoPath || '', profilePhotoUrl,
        createdAt: toIso(profile.createdAt) || (authUser?.metadata?.creationTime ? new Date(authUser.metadata.creationTime).toISOString() : null),
        updatedAt: toIso(profile.updatedAt),
        lastSignInAt: authUser?.metadata?.lastSignInTime ? new Date(authUser.metadata.lastSignInTime).toISOString() : null,
        emailVerified: Boolean(authUser?.emailVerified), disabled: Boolean(authUser?.disabled),
        preferences: profile.preferences && typeof profile.preferences === 'object' ? profile.preferences : {},
      },
      stats: { exhibits: exhibits.length, rooms: rooms.length, photos: exhibits.reduce((n, item) => n + item.photos.length, 0) },
      rooms,
      exhibits,
    });
  } catch (error) {
    console.error('User detail failed:', error);
    res.status(500).json({ error: 'Could not load this user’s museum.' });
  }
});

app.get('/api/export', authenticateAdmin, async (_req, res) => {
  try {
    const [profilesSnapshot, exhibitsSnapshot, authUsers] = await Promise.all([
      firestore.collection('users').get(),
      firestore.collectionGroup('exhibits').get(),
      listAllAuthUsers(),
    ]);
    const authByUid = new Map(authUsers.map(user => [user.uid, user]));
    const profileByUid = new Map(profilesSnapshot.docs.map(item => [item.id, item.data() || {}]));
    const allUids = new Set([...authByUid.keys(), ...profileByUid.keys()]);
    const users = [...allUids].map(uid => {
      const authUser = authByUid.get(uid);
      const profile = profileByUid.get(uid) || {};
      return {
        uid,
        profile,
        authentication: authUser ? {
          email: authUser.email || null,
          displayName: authUser.displayName || null,
          emailVerified: authUser.emailVerified,
          disabled: authUser.disabled,
          creationTime: authUser.metadata?.creationTime || null,
          lastSignInTime: authUser.metadata?.lastSignInTime || null,
        } : null,
      };
    });
    const exhibits = exhibitsSnapshot.docs.map(item => ({ id: item.id, userId: item.ref.parent.parent?.id || '', ...item.data() }));
    res.setHeader('Content-Disposition', 'attachment; filename="littlemuseum-full-data-export.json"');
    res.json({ exportedAt: new Date().toISOString(), users, exhibits, note: 'Photo binary files are not included. Exhibit photo storage paths are included in the photos arrays.' });
  } catch (error) {
    console.error('Export failed:', error);
    res.status(500).json({ error: 'Export failed.' });
  }
});

const port = Number(process.env.PORT || 4173);
if (process.env.NODE_ENV === 'production' || process.argv.includes('--production')) {
  app.use(express.static(path.join(__dirname, 'dist')));
  app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'dist', 'index.html')));
  app.listen(port, () => console.log(`LittleMuseum Admin Dashboard running at http://localhost:${port}`));
} else {
  const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
  app.listen(port, () => console.log(`LittleMuseum Admin Dashboard running at http://localhost:${port}`));
}

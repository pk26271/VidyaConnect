/* NIVORA - app.js */

/* ---------- 2. Helpers ---------- */
let db;
let me = null;
let driveToken = null;
let driveExpiry = 0;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

// Creates an element. Text is added safely, never as HTML.
function el(tag, text = "", props = {}) {
  const node = Object.assign(document.createElement(tag), props);
  node.textContent = text;
  return node;
}

function button(label, action) {
  const node = el("button", label, { type: "button" });
  node.onclick = () => run(action, node);
  return node;
}

// Runs an action and shows any error
async function run(action, node) {
  if (node) node.disabled = true;
  try {
    await action();
  } catch (error) {
    alert(error.message);
  }
  if (node) node.disabled = false;
}

async function must(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

function needLogin() {
  if (!me) {
    location.href = "login.html";
    throw new Error("Please log in first.");
  }
}

// Finds a button in a section by its label and gives it an action
function onButton(section, label, action) {
  const node = $$(`#${section} button`).find((b) => b.textContent.trim() === label);
  if (node) node.onclick = () => run(action, node);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = el("script", "", { src, onload: resolve });
    script.onerror = () => reject(new Error("Could not load " + src));
    document.head.append(script);
  });
}

/* ---------- 3. Account ---------- */
async function logIn() {
  const [email, password] = $$("#account input");
  await must(db.auth.signInWithPassword({ email: email.value, password: password.value }));
  location.href = "index.html";
}

async function signUp() {
  const [username, email, password, accept] = $$("#account input");
  const name = username.value.trim().toLowerCase();

  if (!/^[a-z0-9_]{3,20}$/.test(name)) throw new Error("Username: 3-20 letters, numbers or _");
  if (password.value.length < 8) throw new Error("Password needs 8+ characters.");
  if (!accept.checked) throw new Error("Please accept the Terms and Privacy Policy.");

  const data = await must(db.auth.signUp({
    email: email.value,
    password: password.value,
    options: { data: { username: name } },
  }));

  if (data.session) location.href = "index.html";
  else alert("Check your email, then log in.");
}

async function loadUser() {
  const { data } = await db.auth.getSession();
  if (!data.session) return;

  const { user } = data.session;
  me = await must(db.from("profiles").select().eq("id", user.id).maybeSingle());

  if (!me) {
    const username = user.user_metadata.username || "user_" + user.id.slice(0, 8);
    me = await must(db.from("profiles").insert({ id: user.id, username }).select().single());
  }

  if ($("#profile")) {
  $("#profile h3").textContent = "@" + me.username;
  $('#profile input[type="text"]').value = me.username;
  $("#profile textarea").value = me.bio || "";
  }
  await showFeed();
  await showCounts();
}

async function logOut() {
  await db.auth.signOut();
  location.href = "login.html";
}

async function deleteAccount() {
  needLogin();
  if (!confirm("Delete your account and all posts? Drive files will remain.")) return;
  await must(db.rpc("delete_me"));
  await logOut();
}

/* ---------- 4. Google Drive ---------- */
function connectDrive() {
  if (driveToken && Date.now() < driveExpiry) return Promise.resolve(driveToken);

  return new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: "https://www.googleapis.com/auth/drive.file",
      callback: (result) => {
        if (result.error) return reject(new Error(result.error));
        driveToken = result.access_token;
        driveExpiry = Date.now() + (result.expires_in - 60) * 1000;
        resolve(driveToken);
      },
      error_callback: () => reject(new Error("Google window was closed or blocked.")),
    }).requestAccessToken();
  });
}

async function driveRequest(path, options = {}) {
  const token = await connectDrive();
  const response = await fetch("https://www.googleapis.com/" + path, {
    ...options,
    headers: { Authorization: "Bearer " + token, ...options.headers },
  });
  if (!response.ok) throw new Error("Google Drive error " + response.status);
  return response.status === 204 ? null : response.json();
}

const sendJson = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function getFolder() {
  const type = "application/vnd.google-apps.folder";
  const query = encodeURIComponent(`name='NIVORA' and mimeType='${type}' and trashed=false`);
  const { files } = await driveRequest("drive/v3/files?q=" + query);
  if (files.length) return files[0].id;

  const folder = await driveRequest("drive/v3/files", sendJson({ name: "NIVORA", mimeType: type }));
  return folder.id;
}

async function uploadPhoto(file, folderId) {
  const form = new FormData();
  const info = JSON.stringify({ name: file.name, parents: [folderId] });
  form.append("metadata", new Blob([info], { type: "application/json" }));
  form.append("file", file);

  const { id } = await driveRequest("upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    body: form,
  });
  // Public post photos: anyone with the link can view
  await driveRequest(`drive/v3/files/${id}/permissions`, sendJson({ role: "reader", type: "anyone" }));
  return id;
}

/* ---------- 5. Posts ---------- */
async function publish() {
  needLogin();
  const text = $("#create textarea").value.trim();
  const files = [...$('#create input[type="file"]').files];
  const choice = $("#create select").value;
  const visibility = { "Public": "public", "Followers only": "followers", "Only me": "private" }[choice];

  if (!visibility) throw new Error("Communities are not available yet.");
  if (!text && !files.length) throw new Error("Write something or add a photo.");
  if (files.length && visibility !== "public") throw new Error("Photos need a Public post.");

  const photoIds = [];
  if (files.length) {
    await connectDrive();
    const folderId = await getFolder();
    for (const file of files) photoIds.push(await uploadPhoto(file, folderId));
  }

  const post = await must(db.from("posts").insert({ body: text, visibility }).select().single());
  if (photoIds.length) {
    const rows = photoIds.map((drive_id) => ({ post_id: post.id, drive_id }));
    await must(db.from("post_media").insert(rows));
  }

  $("#create textarea").value = "";
  $('#create input[type="file"]').value = "";
  await showFeed();
  location.href = "index.html";
}

async function showFeed() {
  if (!me || !$("#feed")) return;
  let query = db
    .from("posts")
    .select("*, profiles!posts_user_id_fkey(username), post_media(drive_id), likes(user_id), comments(body, profiles(username))")
    .order("created_at", { ascending: false })
    .limit(50);

  if ($("#home select").value === "Following") {
    const follows = await must(db.from("follows").select("following").eq("follower", me.id));
    query = query.in("user_id", follows.map((f) => f.following));
  }

  const posts = await must(query);
  $("#feed").replaceChildren(...posts.map(postCard));
  $("#home .empty").hidden = posts.length > 0;
}

function postCard(post) {
  const card = el("fieldset");
  card.append(el("legend", "@" + post.profiles.username), el("p", post.body));

  for (const photo of post.post_media) {
    const src = `https://drive.google.com/thumbnail?id=${photo.drive_id}&sz=w1000`;
    const image = el("img", "", { src, alt: "Post photo", width: 300 });
    image.onerror = () => image.replaceWith(el("p", "Photo unavailable."));
    card.append(image);
  }

  const liked = post.likes.some((like) => like.user_id === me.id);
  card.append(button(`${liked ? "Unlike" : "Like"} (${post.likes.length})`, async () => {
    const likes = db.from("likes");
    await must(liked
      ? likes.delete().match({ post_id: post.id, user_id: me.id })
      : likes.insert({ post_id: post.id }));
    await showFeed();
  }));

  if (post.user_id === me.id) {
    card.append(button("Delete", async () => {
      if (!confirm("Delete this post and its Drive photos?")) return;
      for (const photo of post.post_media) {
        await driveRequest("drive/v3/files/" + photo.drive_id, { method: "DELETE" });
      }
      await must(db.from("posts").delete().eq("id", post.id));
      await showFeed();
    }));
  }

  for (const c of post.comments) card.append(el("p", `@${c.profiles.username}: ${c.body}`));

  const input = el("input", "", { type: "text", placeholder: "Comment", maxLength: 500 });
  card.append(input, button("Add comment", async () => {
    await must(db.from("comments").insert({ post_id: post.id, body: input.value.trim() }));
    await showFeed();
  }));
  return card;
}

/* ---------- 6. Explore and profile ---------- */
async function search() {
  needLogin();
  const term = $("#explore input").value.toLowerCase().replace(/[^a-z0-9_]/g, "");
  const users = await must(db.from("profiles").select().neq("id", me.id).ilike("username", `%${term}%`).limit(20));
  const follows = await must(db.from("follows").select("following").eq("follower", me.id));

  const cards = users.map((user) => {
    const card = el("fieldset");
    const following = follows.some((f) => f.following === user.id);
    card.append(el("legend", "@" + user.username), el("p", user.bio));
    card.append(button(following ? "Unfollow" : "Follow", async () => {
      await must(following
        ? db.from("follows").delete().match({ follower: me.id, following: user.id })
        : db.from("follows").insert({ following: user.id }));
      await search();
      await showCounts();
    }));
    card.append(button("Block", async () => {
      await must(db.from("follows").delete().match({ follower: me.id, following: user.id }));
      await must(db.from("blocks").insert({ blocked: user.id }));
      await search();
    }));
    return card;
  });

  $("#results").replaceChildren(...cards);
  $("#explore .empty").hidden = cards.length > 0;
}

async function showCounts() {
  if (!$("#profile")) return;
  const count = async (table, column) => {
    const result = await db.from(table).select("*", { count: "exact", head: true }).eq(column, me.id);
    return result.count || 0;
  };
  const followers = await count("follows", "following");
  const following = await count("follows", "follower");
  const posts = await count("posts", "user_id");
  $("#profile h3 + p").textContent = `${followers} followers | ${following} following | ${posts} posts`;
}

async function saveProfile() {
  needLogin();
  const username = $('#profile input[type="text"]').value.trim().toLowerCase();
  const bio = $("#profile textarea").value;
  await must(db.from("profiles").update({ username, bio }).eq("id", me.id));
  await loadUser();
  alert("Profile saved.");
}

async function sendReport() {
  needLogin();
  const reason = $("#privacy textarea").value.trim();
  if (!reason) throw new Error("Write the reason first.");
  await must(db.from("reports").insert({ reason }));
  $("#privacy textarea").value = "";
  alert("Report sent.");
}

async function exportData() {
  needLogin();
  const data = { profile: me };
  const tables = { posts: "user_id", comments: "user_id", likes: "user_id", follows: "follower", blocks: "blocker" };
  for (const [table, column] of Object.entries(tables)) {
    data[table] = await must(db.from(table).select().eq(column, me.id));
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)]));
  el("a", "", { href: url, download: "nivora-data.json" }).click();
}

/* ---------- 7. Start ---------- */
async function start() {
  $("#home select")?.after(el("div", "", { id: "feed" }));
  $("#explore .empty")?.before(el("div", "", { id: "results" }));

  // Dark theme on every page
  let isDark = false;
  try { isDark = localStorage.getItem("dark") === "1"; } catch {}
  document.documentElement.classList.toggle("dark", isDark);
  const dark = $("#dark");
  if (dark) {
    dark.checked = isDark;
    dark.onchange = () => {
      document.documentElement.classList.toggle("dark", dark.checked);
      try { localStorage.setItem("dark", dark.checked ? "1" : "0"); } catch {}
    };
  }

  await loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js");
  await loadScript("https://accounts.google.com/gsi/client");
  db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  onButton("account", "Log in", logIn);
  onButton("account", "Create account", signUp);
  onButton("create", "Publish", publish);
  onButton("explore", "Search", search);
  onButton("profile", "Save profile", saveProfile);
  onButton("drive", "Connect Google Drive", async () => {
    await connectDrive();
    alert("Drive connected.");
  });
  onButton("drive", "Disconnect", () => {
    if (!driveToken) throw new Error("Drive is not connected in this session.");
    if (!confirm("Disconnect Drive? Some photos may stop showing. Files are not deleted.")) return;
    google.accounts.oauth2.revoke(driveToken);
    driveToken = null;
  });
  onButton("drive", "Retry media", showFeed);
  onButton("privacy", "Export my data", exportData);
  onButton("privacy", "Log out", logOut);
  onButton("privacy", "Delete account", deleteAccount);
  onButton("privacy", "Send report", sendReport);
  if ($("#home select")) $("#home select").onchange = () => run(showFeed);
  $$("#home option").filter((o) => o.text === "Community").forEach((o) => (o.disabled = true));

  // Features that are not built yet are switched off
  $$('#communities :is(input, textarea, select, button), #profile input[type="file"]')
    .forEach((node) => (node.disabled = true));
  $$("#drive button, #privacy button")
    .filter((b) => ["Delete NIVORA files", "Save settings"].includes(b.textContent.trim()))
    .forEach((node) => (node.disabled = true));

  // Send people to the right page
  const { data } = await db.auth.getSession();
  const onAuthPage = document.body.classList.contains("auth");
  if (!data.session && !onAuthPage && !document.body.classList.contains("legal")) {
    return location.replace("login.html");
  }
  if (data.session && onAuthPage) return location.replace("index.html");

  await loadUser();
}

run(start);

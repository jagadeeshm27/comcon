const API_BASE_URL = 'https://comcon-backend.onrender.com/api';

// Guard: no real token, no app. This replaces the old "Skip to the app"
// loophole where index.html could be opened directly with no login at all.
(function requireLogin() {
    const token = localStorage.getItem('comcon_token');
    if (!token) {
        window.location.href = 'login.html';
    }
})();

function getCurrentUser() {
    const raw = localStorage.getItem('comcon_user');
    return raw ? JSON.parse(raw) : null;
}

function authHeaders() {
    const token = localStorage.getItem('comcon_token');
    return token ? { Authorization: `Bearer ${token}` } : {};
}

// Small fetch wrapper so every call doesn't repeat auth headers + error handling.
async function apiFetch(path, options = {}) {
    const res = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...(options.headers || {})
        }
    });
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Request failed (${res.status})`);
    }
    return res.json();
}

// Application State Management
let navigationHistory = ['home-view'];
let currentGroupId = null;

// Populated from the backend on load — see loadCommunities(). Keyed by
// each community's real MongoDB _id, not a made-up local id, so state
// actually survives a refresh or a fresh login.
let communities = {};

// Pushes whichever sub-arrays changed for a community up to the backend.
// Called after any local mutation (claiming a slot, sending a message,
// starring a friend, promoting someone) so it isn't just in-memory.
async function syncCommunity(groupId, fields) {
    if (!groupId || String(groupId).startsWith('local-')) return; // not backend-saved yet
    try {
        await apiFetch(`/communities/${groupId}`, {
            method: 'PATCH',
            body: JSON.stringify(fields)
        });
    } catch (err) {
        console.error('Sync failed:', err);
    }
}

// Fetches every community the logged-in user belongs to (the backend
// auto-joins them to the shared default "ComCon" community too) and
// rebuilds the sidebar + Home grid from scratch so there's no leftover
// static/demo markup sitting around.
async function loadCommunities() {
    try {
        const { communities: list } = await apiFetch('/communities/mine');
        communities = {};
        list.forEach(c => { communities[c._id] = c; });

        document.querySelectorAll('.sidebar-item[data-view="group"]').forEach(el => el.remove());
        document.getElementById('home-communities-grid').innerHTML = '';

        Object.entries(communities).forEach(([id, community]) => renderCommunityNav(id, community));
    } catch (err) {
        console.error('Failed to load communities:', err);
        alert(`Couldn't reach the ComCon backend at ${API_BASE_URL}. Is your server running?`);
    }
}

// Adds one community's sidebar button + Home grid card. Shared by
// loadCommunities() (on page load) and submitCreateCommunity() (right
// after creating one), so there's one place that builds this markup.
function renderCommunityNav(id, community) {
    const sidebar = document.getElementById('app-sidebar');
    const newBtn = document.createElement('button');
    newBtn.className = 'sidebar-item';
    newBtn.setAttribute('data-view', 'group');
    newBtn.setAttribute('data-id', id);
    newBtn.title = community.name;
    newBtn.onclick = () => switchToGroup(id, community.name, community.img);
    newBtn.innerHTML = `<img src="${community.img}" class="sidebar-group-img" alt="Icon"><span class="sidebar-label">${escapeHtml(community.name)}</span>`;
    sidebar.insertBefore(newBtn, document.querySelector('.create-community-btn'));

    const grid = document.getElementById('home-communities-grid');
    const card = document.createElement('div');
    card.className = 'community-card';
    card.setAttribute('data-id', id);
    card.onclick = () => switchToGroup(id, community.name, community.img);
    card.innerHTML = `
        <img src="${community.img}" class="card-banner-img" alt="Banner">
        <div class="card-info">
            <h3>${escapeHtml(community.name)}</h3>
            <p class="card-location">📍 Supreme Leader Managed (${community.joinType === 'auto' ? 'Auto-Join' : 'Manual Approval'})</p>
        </div>`;
    grid.appendChild(card);
}

// --- PRESENCE HEARTBEAT — powers the real "members active right now" count ---
function startPresenceHeartbeat() {
    const ping = () => apiFetch('/auth/ping', { method: 'POST' }).catch(() => {});
    ping();
    setInterval(ping, 30000);

    const pollCount = async () => {
        try {
            const { count } = await apiFetch('/auth/online-count');
            const el = document.getElementById('online-count-num');
            if (el) el.textContent = count;
        } catch (err) { /* backend may be briefly unreachable — skip this tick */ }
    };
    pollCount();
    setInterval(pollCount, 20000);
}

document.addEventListener('DOMContentLoaded', () => {
    // 1. Header dropdowns (Profile, Inbox) — click to toggle, click outside
    //    or mouse-leave to close.
    setupDropdown('profile-btn', 'profile-menu');
    setupDropdown('inbox-btn', 'inbox-menu');

    // 2. Discord Sidebar Collapse Toggle
    const menuToggleBtn = document.getElementById('menu-toggle-btn');
    const appSidebar = document.getElementById('app-sidebar');
    if (menuToggleBtn) {
        menuToggleBtn.addEventListener('click', () => {
            appSidebar.classList.toggle('collapsed');
        });
    }

    // 3. Comi buddy widget wiring
    const buddyForm = document.getElementById('buddy-form');
    if (buddyForm) {
        buddyForm.addEventListener('submit', (e) => {
            e.preventDefault();
            submitBuddyMessage();
        });
    }

    // 4. Hero sky theme — changes with the time of day
    applyHeroTimeTheme();

    // 4b. Apply stored appearance/accessibility preferences (Settings > Appearance/Accessibility)
    applyStoredTheme();
    applyStoredAccessibility();

    // 5. Load this user's real communities from the backend, then the
    //    views that depend on that data (global friends aggregates
    //    across all of them, so it has to wait).
    loadCommunities().then(renderGlobalFriends);

    // 6. Heartbeat so the "active right now" count on Home is real.
    startPresenceHeartbeat();

    // 7. Enter key sends a chat message, same as clicking the send button
    const chatInput = document.getElementById('chat-input');
    if (chatInput) {
        chatInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                sendChatMessage();
            }
        });
    }
});

// Generic header dropdown: click toggles it, clicking anywhere else closes
// it, and moving the mouse off it closes it too — but only after a short
// delay, so crossing the small gap between the icon and the menu on the
// way to click an item doesn't close the menu out from under you.
function setupDropdown(btnId, menuId) {
    const btn = document.getElementById(btnId);
    const menu = document.getElementById(menuId);
    if (!btn || !menu) return;
    const container = btn.closest('.profile-dropdown-container') || btn.parentElement;
    let closeTimer = null;

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = menu.classList.contains('hidden');
        document.querySelectorAll('.dropdown-menu').forEach(m => m.classList.add('hidden'));
        if (willOpen) menu.classList.remove('hidden');
    });

    document.addEventListener('click', (e) => {
        if (!menu.classList.contains('hidden') && !container.contains(e.target)) {
            menu.classList.add('hidden');
        }
    });

    if (container) {
        container.addEventListener('mouseleave', () => {
            closeTimer = setTimeout(() => menu.classList.add('hidden'), 350);
        });
        container.addEventListener('mouseenter', () => {
            if (closeTimer) {
                clearTimeout(closeTimer);
                closeTimer = null;
            }
        });
    }
}

// ============================================================
// HERO SKY — swaps the banner's gradient + scene by time of day
// ============================================================
function getTimeBand(hour) {
    if (hour >= 5 && hour < 7) return 'sunrise';
    if (hour >= 7 && hour < 12) return 'morning';
    if (hour >= 12 && hour < 17) return 'afternoon';
    if (hour >= 17 && hour < 20) return 'evening';
    return 'night'; // 20:00–5:00
}

const HERO_SCENES = {
    sunrise: () => [
        { emoji: '🌅', cls: 'sun', style: 'top:18%; right:16%;' },
        { emoji: '☁️', cls: 'cloud', style: 'top:52%; right:8%;' }
    ],
    morning: () => [
        { emoji: '☀️', cls: 'sun', style: 'top:12%; right:18%;' },
        { emoji: '☁️', cls: 'cloud', style: 'top:22%; right:6%; animation-delay:.5s;' },
        { emoji: '☁️', cls: 'cloud', style: 'top:44%; right:22%; font-size:1.3rem; animation-delay:1.5s;' }
    ],
    afternoon: () => [
        { emoji: '☀️', cls: 'sun', style: 'top:14%; right:16%;' },
        { emoji: '☁️', cls: 'cloud', style: 'top:48%; right:10%; font-size:1.3rem; opacity:.6;' }
    ],
    evening: () => [
        { emoji: '🌙', cls: 'moon', style: 'top:12%; right:18%;' },
        { emoji: '🍪', cls: 'snack', style: 'top:50%; right:9%;' },
        { emoji: '🍵', cls: 'snack', style: 'top:34%; right:26%; font-size:1.2rem; animation-delay:1s;' }
    ],
    night: () => [
        { emoji: '🌙', cls: 'moon', style: 'top:12%; right:18%;' },
        { emoji: '⭐', cls: 'star', style: 'top:20%; right:34%; animation-delay:.2s;' },
        { emoji: '⭐', cls: 'star', style: 'top:38%; right:10%; animation-delay:1s;' },
        { emoji: '⭐', cls: 'star', style: 'top:55%; right:28%; animation-delay:1.6s;' }
    ]
};

function applyHeroTimeTheme() {
    const banner = document.getElementById('hero-banner');
    const scene = document.getElementById('hero-scene');
    if (!banner || !scene) return;

    const band = getTimeBand(new Date().getHours());

    banner.classList.remove('time-sunrise', 'time-morning', 'time-afternoon', 'time-evening', 'time-night');
    banner.classList.add(`time-${band}`);

    scene.innerHTML = '';
    HERO_SCENES[band]().forEach(item => {
        const span = document.createElement('span');
        span.className = `scene-emoji ${item.cls}`;
        span.setAttribute('style', item.style);
        span.textContent = item.emoji;
        scene.appendChild(span);
    });
}

// --- NAVIGATION & HISTORY ROUTING ---
function pushView(viewId) {
    if (navigationHistory[navigationHistory.length - 1] !== viewId) {
        navigationHistory.push(viewId);
    }
}

function goBack() {
    if (navigationHistory.length > 1) {
        navigationHistory.pop();
        const previousView = navigationHistory[navigationHistory.length - 1];
        
        document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active-view'));
        document.getElementById(previousView).classList.add('active-view');
    }
}

function goHome() {
    pushView('home-view');
    document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active-view'));
    document.getElementById('home-view').classList.add('active-view');
}

// --- GLOBAL FRIENDS VIEW (aggregated across every community) ---
function showGlobalFriends() {
    pushView('friends-view');
    document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active-view'));
    document.getElementById('friends-view').classList.add('active-view');
    renderGlobalFriends();
}

function getAllFriends() {
    const all = [];
    Object.entries(communities).forEach(([id, community]) => {
        (community.friends || []).forEach(f => {
            all.push({ ...f, communityId: id, source: community.name });
        });
    });
    return all;
}

function renderGlobalFriends() {
    const list = document.getElementById('global-friends-list');
    if (!list) return;

    const all = getAllFriends();
    if (all.length === 0) {
        list.innerHTML = `<p class="friends-view-sub">No friends yet — join a community and say hi!</p>`;
        return;
    }

    list.innerHTML = all.map(f => `
        <div class="global-friend-row">
            <span class="global-friend-avatar">${f.avatar}</span>
            <div class="global-friend-info">
                <div class="global-friend-name">${escapeHtml(f.name)} ${f.closeFriend ? '<span title="Close friend">⭐</span>' : ''}</div>
                <div class="global-friend-source">from ${escapeHtml(f.source)}</div>
            </div>
        </div>
    `).join('');
}

// Channel Tab Switcher within Communities
function switchChannel(channelName, btnElement) {
    document.querySelectorAll('.sub-nav-item').forEach(el => el.classList.remove('active'));
    btnElement.classList.add('active');

    document.querySelectorAll('.channel-content').forEach(el => el.classList.remove('active-channel'));
    document.getElementById(`channel-${channelName}`).classList.add('active-channel');
}

// Switch to specific community workspace view
function switchToGroup(groupId, groupName, groupImgUrl) {
    pushView('group-view');
    currentGroupId = groupId;

    document.querySelectorAll('.sidebar-item').forEach(nav => {
        nav.classList.remove('active');
        if (nav.getAttribute('data-id') === groupId) {
            nav.classList.add('active');
        }
    });

    document.getElementById('server-title-header').textContent = groupName;
    document.getElementById('admin-group-avatar').src = groupImgUrl;

    document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active-view'));
    document.getElementById('group-view').classList.add('active-view');

    // Always default back to the Chats tab when entering a community,
    // and load THIS community's chat + slots + friends — not whatever
    // was left over from the last one.
    const chatsTabBtn = document.querySelector('.sub-nav-item[onclick*="chats"]');
    if (chatsTabBtn) switchChannel('chats', chatsTabBtn);
    renderChatMessages(groupId);
    renderSlots(groupId);
    renderFriends(groupId);

    const community = communities[groupId];
    const countEl = document.getElementById('members-count');
    if (countEl && community) countEl.textContent = (community.members || []).length;
}

// --- HEADER ACCOUNT MENU ---
function openMyProfile() {
    document.getElementById('profile-menu').classList.add('hidden');
    document.getElementById('profile-stat-communities').textContent = Object.keys(communities).length;
    document.getElementById('profile-stat-friends').textContent = getAllFriends().length;

    const user = getCurrentUser();
    document.getElementById('profile-modal-name').textContent = user ? user.username : 'Not signed in';
    document.getElementById('profile-card-handle').textContent = user ? `@${user.username}` : '';

    document.getElementById('profile-status-options').classList.add('hidden');
    reflectStatusInUI(getStoredStatus());

    document.getElementById('profile-modal').classList.remove('hidden');
}
function closeMyProfile() {
    document.getElementById('profile-modal').classList.add('hidden');
}

function copyUsername() {
    const user = getCurrentUser();
    if (!user) return;
    navigator.clipboard.writeText(user.username).then(() => {
        const btn = document.querySelector('.copy-username-btn');
        if (btn) { const old = btn.textContent; btn.textContent = '✅'; setTimeout(() => btn.textContent = old, 1200); }
    });
}

function toggleStatusExpand() {
    document.getElementById('profile-status-options').classList.toggle('hidden');
}

// Status is device-local for now — there's no PATCH /users/me route yet
// to persist it to the backend, so this is intentionally localStorage-only.
function getStoredStatus() {
    return localStorage.getItem('comcon_status') || 'online';
}
function reflectStatusInUI(status) {
    const isOnline = status === 'online';
    const label = isOnline ? 'Online' : 'Offline (vigilant)';

    const dot = document.getElementById('profile-status-dot');
    if (dot) dot.classList.toggle('offline', !isOnline);
    const dotInline = document.getElementById('status-dot-inline');
    if (dotInline) dotInline.style.background = isOnline ? '#22c55e' : '#64748b';
    const label1 = document.getElementById('profile-status-label');
    if (label1) label1.textContent = label;
    const select = document.getElementById('settings-status-select');
    if (select) select.value = status;
}
function setProfileStatus(status) {
    localStorage.setItem('comcon_status', status);
    reflectStatusInUI(status);
    document.getElementById('profile-status-options').classList.add('hidden');
}

function openSettings() {
    document.getElementById('profile-menu').classList.add('hidden');

    const user = getCurrentUser();
    const usernameField = document.getElementById('settings-username');
    const emailField = document.getElementById('settings-email');
    const phoneField = document.getElementById('settings-phone');
    if (usernameField) usernameField.value = user ? user.username : '';
    if (emailField) emailField.value = user ? user.email : '';
    if (phoneField) phoneField.value = localStorage.getItem('comcon_phone') || '';
    reflectStatusInUI(getStoredStatus());

    switchSettingsSection('account');
    document.getElementById('settings-modal').classList.remove('hidden');
}
function closeSettings() {
    const phoneField = document.getElementById('settings-phone');
    if (phoneField) localStorage.setItem('comcon_phone', phoneField.value.trim());
    document.getElementById('settings-modal').classList.add('hidden');
}

function switchSettingsSection(key) {
    document.querySelectorAll('.settings-nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.section === key);
    });
    document.querySelectorAll('.settings-panel').forEach(panel => {
        panel.classList.toggle('active', panel.id === `settings-panel-${key}`);
    });
}

// --- APPEARANCE (real light/dark theme, persisted per device) ---
function setTheme(mode) {
    document.body.classList.toggle('theme-dark', mode === 'dark');
    localStorage.setItem('comcon_theme', mode);
    document.getElementById('theme-option-light').classList.toggle('active', mode === 'light');
    document.getElementById('theme-option-dark').classList.toggle('active', mode === 'dark');
}
function applyStoredTheme() {
    const stored = localStorage.getItem('comcon_theme') || 'light';
    setTheme(stored);
}

// --- ACCESSIBILITY ---
function toggleReduceMotion(checked) {
    document.body.classList.toggle('reduce-motion', checked);
    localStorage.setItem('comcon_reduce_motion', checked ? '1' : '0');
}
function applyStoredAccessibility() {
    const reduceMotion = localStorage.getItem('comcon_reduce_motion') === '1';
    document.body.classList.toggle('reduce-motion', reduceMotion);
    const checkbox = document.getElementById('settings-reduce-motion');
    if (checkbox) checkbox.checked = reduceMotion;
}

function logOut() {
    document.getElementById('profile-menu').classList.add('hidden');
    const confirmed = confirm("Log out of ComCon?");
    if (confirmed) {
        localStorage.removeItem('comcon_token');
        localStorage.removeItem('comcon_user');
        window.location.href = 'login.html';
    }
}

// --- HEADER HELP ICON — toggles Comi; seeds the help message only when opening ---
function openHelpViaComi() {
    const panel = document.getElementById('buddy-panel');
    const wasHidden = panel.classList.contains('hidden');

    toggleBuddy(); // no argument = toggle based on current state

    if (wasHidden) {
        showBuddyTyping();
        setTimeout(() => {
            removeBuddyTyping();
            addBuddyMessage('bot', parseBuddyCommand('help'));
            animateBuddyTalk();
        }, 400);
    }
}

// --- COMMUNITY CREATION & SUPREME LEADER CONTROLS ---
function openCreateModal() {
    document.getElementById('create-community-modal').classList.remove('hidden');
}

function closeCreateModal() {
    document.getElementById('create-community-modal').classList.add('hidden');
}

async function submitCreateCommunity() {
    const name = document.getElementById('new-community-name').value.trim();
    const img = document.getElementById('new-community-img').value.trim() || 'https://images.unsplash.com/photo-1511512578047-dfb367046420?w=100&h=100&fit=crop';
    const joinType = document.getElementById('new-community-join-type').value;

    if (!name) {
        alert("Please enter a valid community name.");
        return;
    }

    try {
        const { community } = await apiFetch('/communities', {
            method: 'POST',
            body: JSON.stringify({ name, img, joinType })
        });

        communities[community._id] = community;
        renderCommunityNav(community._id, community);

        closeCreateModal();
        showHailOverlay(community.name, () => switchToGroup(community._id, community.name, community.img));
    } catch (err) {
        alert(`Couldn't create the community: ${err.message}`);
    }
}

// Plays the bowing-character "Hail the Supreme Leader" moment, then
// runs the callback (used to enter the freshly created community).
function showHailOverlay(communityName, onDone) {
    const overlay = document.getElementById('hail-overlay');
    const torso = document.getElementById('hail-torso');
    const subtext = document.getElementById('hail-subtext');
    if (!overlay) { if (onDone) onDone(); return; }

    subtext.textContent = `${communityName} bends the knee to its founder`;

    // restart the bow animation even if it was just played
    if (torso) {
        torso.style.animation = 'none';
        void torso.getBBox();
        torso.style.animation = '';
    }

    overlay.classList.remove('hidden');

    setTimeout(() => {
        overlay.classList.add('hidden');
        if (onDone) onDone();
    }, 2400);
}

// --- MEMBERS MODAL — open to everyone; owner-only controls render conditionally ---
function isSupremeLeader(community) {
    const user = getCurrentUser();
    return !!(user && community && community.supremeLeader === user.username);
}

function openMembersModal() {
    if (!currentGroupId) return;
    renderMembers(currentGroupId);
    document.getElementById('members-modal').classList.remove('hidden');
}
function closeMembersModal() {
    document.getElementById('members-modal').classList.add('hidden');
}

function renderMembers(groupId) {
    const community = communities[groupId];
    const listEl = document.getElementById('members-list');
    const controlsEl = document.getElementById('supreme-leader-controls');
    if (!community || !listEl) return;

    const members = community.members || [];
    listEl.innerHTML = members.map(name => {
        let badge = '';
        if (name === community.supremeLeader) badge = '<span class="role-badge leader">👑 Supreme Leader</span>';
        else if ((community.commandors || []).includes(name)) badge = '<span class="role-badge commandor">🎖 Commandor</span>';
        return `
            <div class="member-row">
                <span class="member-avatar">🙂</span>
                <span class="member-name">${escapeHtml(name)}</span>
                ${badge}
            </div>
        `;
    }).join('') || '<p class="friends-empty">No members yet.</p>';

    controlsEl.classList.toggle('hidden', !isSupremeLeader(community));
}

// Only reachable from inside the Members modal, and only rendered visible
// there for the actual Supreme Leader — see renderMembers().
function promptAssignRole() {
    const community = communities[currentGroupId];
    if (!community) return;

    const memberName = prompt(`Promote who to Commandor?\nMembers: ${community.members.join(', ')}`);
    if (!memberName) return;
    if (!community.members.includes(memberName)) {
        alert(`${memberName} isn't a member of this community.`);
        return;
    }

    if (!community.commandors.includes(memberName)) {
        community.commandors.push(memberName);
    }
    renderMembers(currentGroupId);
    syncCommunity(currentGroupId, { commandors: community.commandors });
    alert(`${memberName} has been appointed as a Commandor.`);
}

// Permanently deletes the community currently open in the group view.
// Only reachable by the Supreme Leader (gated in the Members modal, and
// double-checked server-side too).
async function deleteCurrentCommunity() {
    if (!currentGroupId || !communities[currentGroupId]) {
        alert("No community is currently open.");
        return;
    }

    const name = communities[currentGroupId].name;
    const confirmDelete = confirm(`Delete "${name}" permanently? This removes the community for every member and can't be undone.`);
    if (!confirmDelete) return;

    const deletedId = currentGroupId;

    try {
        await apiFetch(`/communities/${deletedId}`, { method: 'DELETE' });
    } catch (err) {
        alert(`Couldn't delete on the server: ${err.message}`);
        return;
    }

    delete communities[deletedId];

    const sidebarBtn = document.querySelector(`.sidebar-item[data-id="${deletedId}"]`);
    if (sidebarBtn) sidebarBtn.remove();
    const card = document.querySelector(`.community-card[data-id="${deletedId}"]`);
    if (card) card.remove();

    currentGroupId = null;
    closeMembersModal();
    alert(`"${name}" has been deleted.`);
    goHome();
}

// --- GAME SLOTS MODULE ---
// Renders every slot post for the current community — filled ones AND
// open ones — so the whole community can browse what's happening, not
// just what's still available.
function renderSlots(groupId) {
    const list = document.getElementById('dynamic-slots-list');
    const community = communities[groupId];
    if (!list || !community) return;

    if (community.slots.length === 0) {
        list.innerHTML = `<p class="empty-slots-msg">No game slots posted yet — be the first to open one!</p>`;
        return;
    }

    list.innerHTML = community.slots.map(slot => {
        const openSeats = slot.capacity - slot.participants.length;
        const isFull = openSeats <= 0;

        const filledPills = slot.participants.map(name =>
            `<div class="seat-pill filled"><span class="seat-avatar">🎮</span>${escapeHtml(name)}</div>`
        ).join('');

        const openPills = isFull ? '' : Array.from({ length: openSeats }).map(() =>
            `<button type="button" class="seat-pill open" onclick="claimSlot('${slot.id}')">+ Claim Slot</button>`
        ).join('');

        return `
            <div class="slot-request-card ${isFull ? 'slot-full' : ''}" id="${slot.id}">
                <div class="slot-title">
                    <span>${escapeHtml(slot.title)}</span>
                    <span class="slot-time">${escapeHtml(slot.time)}</span>
                </div>
                <div class="slot-fill-status ${isFull ? 'full' : ''}">${slot.participants.length}/${slot.capacity} filled ${isFull ? '🔒 Full' : '🟢 Open'}</div>
                <div class="slot-seats-row">${filledPills}${openPills}</div>
            </div>
        `;
    }).join('');
}

// Claims ONE open seat on a slot — the slot post itself stays visible
// (filled or not) so the community can keep browsing it.
function claimSlot(slotId) {
    const community = communities[currentGroupId];
    if (!community) return;
    const slot = community.slots.find(s => s.id === slotId);
    if (!slot) return;

    if (slot.participants.length >= slot.capacity) {
        alert("This slot just filled up.");
        renderSlots(currentGroupId);
        return;
    }

    slot.participants.push('You');
    renderSlots(currentGroupId);
    syncCommunity(currentGroupId, { slots: community.slots });
}

// Lets any community member post a new slot for others to explore/claim.
function openNewSlotPrompt() {
    if (!currentGroupId) return;
    const title = prompt("What's the slot for? (e.g. Squad Match 2)");
    if (!title) return;
    const time = prompt("When? (e.g. 9:00 PM)", "9:00 PM") || 'TBD';
    let capacity = parseInt(prompt("How many total seats?", "4"), 10);
    if (!capacity || capacity < 1) capacity = 4;

    const community = communities[currentGroupId];
    community.slots.push({
        id: 'slot-' + Date.now(),
        title,
        time,
        capacity,
        participants: []
    });
    renderSlots(currentGroupId);
    syncCommunity(currentGroupId, { slots: community.slots });
}

// --- CHATS & STICKERS MODULE ---
// Renders the CURRENT community's chat thread. Called whenever you enter
// a community, so switching from one to another shows the right messages
// instead of whatever was left in the DOM from the last one.
function renderChatMessages(groupId) {
    const container = document.querySelector('.chat-messages-container');
    const community = communities[groupId];
    if (!container || !community) return;

    if (community.chatMessages.length === 0) {
        container.innerHTML = `<p class="empty-chat-msg">No messages yet — say hi to kick things off 👋</p>`;
        return;
    }

    container.innerHTML = community.chatMessages.map(m => {
        const bubbleInner = m.type === 'comoji'
            ? `<div class="comoji-bubble">${getComojiSvg(m.comojiId)}</div>`
            : `<div class="chat-text">${escapeHtml(m.text)}</div>`;

        if (m.sender === 'them') {
            return `<div class="chat-row-msg them">
                <span class="chat-avatar">${m.avatar || '🙂'}</span>
                <div class="chat-message-bubble ${m.type === 'comoji' ? 'is-comoji' : ''}">
                    <div class="chat-user">${escapeHtml(m.name || 'Member')} ${m.tag ? `<span class="chat-user-tag">${escapeHtml(m.tag)}</span>` : ''}</div>
                    ${bubbleInner}
                </div>
            </div>`;
        }
        return `<div class="chat-row-msg you">
            <span class="chat-avatar">🙂</span>
            <div class="chat-message-bubble ${m.type === 'comoji' ? 'is-comoji' : ''}"><div class="chat-user">You</div>${bubbleInner}</div>
        </div>`;
    }).join('');
    container.scrollTop = container.scrollHeight;
}

function sendChatMessage() {
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text || !currentGroupId) return;

    const community = communities[currentGroupId];
    community.chatMessages.push({ sender: 'you', text, type: 'text' });
    input.value = '';
    renderChatMessages(currentGroupId);
    syncCommunity(currentGroupId, { chatMessages: community.chatMessages });
}

// ============================================================
// COMOJI — original mascot-based reactions (the same chibi
// character from the "Hail the Supreme Leader" moment, redrawn
// with different expressions). Not emoji, not photos — this is
// what gives the app a consistent face instead of borrowed icons.
// ============================================================
const COMOJIS = [
    { id: 'gg', label: 'GG!', svg: `<svg viewBox="0 0 64 64"><circle cx="32" cy="35" r="25" fill="#fcd9b8"/><path d="M8 32 Q9 8 32 6 Q55 8 56 32 Q46 18 32 18 Q18 18 8 32Z" fill="#1e1b4b"/><path d="M22 33 Q26 29 30 33" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M34 33 Q38 29 42 33" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M23 43 Q32 51 41 43" stroke="#1e1b4b" stroke-width="2.8" fill="none" stroke-linecap="round"/><path d="M50 12 L52.5 18 L59 20 L52.5 22 L50 28 L47.5 22 L41 20 L47.5 18 Z" fill="#fbbf24"/></svg>` },
    { id: 'wave', label: 'Hi!', svg: `<svg viewBox="0 0 64 64"><circle cx="30" cy="35" r="25" fill="#fcd9b8"/><path d="M6 32 Q7 8 30 6 Q53 8 54 32 Q44 18 30 18 Q16 18 6 32Z" fill="#1e1b4b"/><circle cx="21" cy="34" r="2.8" fill="#1e1b4b"/><circle cx="37" cy="34" r="2.8" fill="#1e1b4b"/><path d="M20 44 Q30 50 40 44" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M48 20 Q56 16 58 24 Q59 30 53 32 L49 26 Z" fill="#fcd9b8"/><path d="M52 16 L53 22 M56 16 L56.5 22 M59 17 L59 23" stroke="#fcd9b8" stroke-width="2.4" stroke-linecap="round"/></svg>` },
    { id: 'hype', label: 'Hype!', svg: `<svg viewBox="0 0 64 64"><circle cx="32" cy="36" r="25" fill="#fcd9b8"/><path d="M8 33 Q9 9 32 7 Q55 9 56 33 Q46 19 32 19 Q18 19 8 33Z" fill="#1e1b4b"/><path d="M22 30 L24 34 L22 38 L20 34 Z M40 30 L42 34 L40 38 L38 34 Z" fill="#fbbf24"/><ellipse cx="32" cy="46" rx="6" ry="5" fill="#1e1b4b"/><path d="M48 40 Q54 34 51 26 Q58 30 56 40 Q55 46 48 46 Q44 46 44 42 Q46 44 48 40Z" fill="#f97316"/></svg>` },
    { id: 'sleepy', label: 'Sleepy', svg: `<svg viewBox="0 0 64 64"><circle cx="30" cy="36" r="25" fill="#fcd9b8"/><path d="M6 33 Q7 9 30 7 Q53 9 54 33 Q44 19 30 19 Q16 19 6 33Z" fill="#1e1b4b"/><path d="M19 37 Q23 39 27 37" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M33 37 Q37 39 41 37" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><ellipse cx="30" cy="47" rx="5" ry="3.5" fill="#1e1b4b" opacity="0.7"/><text x="42" y="18" font-size="10" fill="#9891ac" font-family="sans-serif" font-weight="700">z</text><text x="50" y="10" font-size="7" fill="#9891ac" font-family="sans-serif" font-weight="700">z</text></svg>` },
    { id: 'heart', label: 'Love it', svg: `<svg viewBox="0 0 64 64"><circle cx="32" cy="35" r="25" fill="#fcd9b8"/><path d="M8 32 Q9 8 32 6 Q55 8 56 32 Q46 18 32 18 Q18 18 8 32Z" fill="#1e1b4b"/><path d="M22 33 Q19 29 23 27 Q26 26 26 30 Q26 26 29 27 Q33 29 26 34 Z" fill="#f43f5e"/><path d="M34 33 Q31 29 35 27 Q38 26 38 30 Q38 26 41 27 Q45 29 38 34 Z" fill="#f43f5e"/><path d="M23 43 Q32 49 41 43" stroke="#1e1b4b" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M49 16 Q46 12 50 10 Q53 9 53 13 Q53 9 56 10 Q60 12 53 17 Z" fill="#f43f5e"/></svg>` }
];

const comojiSvgCache = {};
COMOJIS.forEach(c => { comojiSvgCache[c.id] = c.svg; });
function getComojiSvg(id) {
    return comojiSvgCache[id] || '<span>💬</span>';
}

function toggleComojiPicker() {
    const picker = document.getElementById('comoji-picker');
    if (!picker) return;
    const willOpen = picker.classList.contains('hidden');
    if (willOpen && !picker.dataset.rendered) {
        renderComojiPicker();
        picker.dataset.rendered = 'true';
    }
    picker.classList.toggle('hidden', !willOpen);
}

function renderComojiPicker() {
    const picker = document.getElementById('comoji-picker');
    if (!picker) return;
    picker.innerHTML = COMOJIS.map(c => `
        <button class="comoji-option" title="${escapeHtml(c.label)}" onclick="sendComoji('${c.id}')">${c.svg}</button>
    `).join('');
}

function sendComoji(comojiId) {
    if (!currentGroupId) return;
    const community = communities[currentGroupId];
    community.chatMessages.push({ sender: 'you', type: 'comoji', comojiId });
    renderChatMessages(currentGroupId);
    syncCommunity(currentGroupId, { chatMessages: community.chatMessages });
    document.getElementById('comoji-picker').classList.add('hidden');
}

document.addEventListener('click', (e) => {
    const anchor = document.querySelector('.comoji-picker-anchor');
    const picker = document.getElementById('comoji-picker');
    if (anchor && picker && !anchor.contains(e.target)) {
        picker.classList.add('hidden');
    }
});
// SHOP — face-moji builder (characters x outfits x glasses)
// ============================================================
const FACE_MOJI_ITEMS = {
    characters: [
        { id: 'white-cat', name: 'White Cat', icon: '🐱' },
        { id: 'brown-cat', name: 'Brown Cat', icon: '🐈' },
        { id: 'golden-retriever', name: 'Golden Retriever', icon: '🐕' },
        { id: 'rat', name: 'Rat', icon: '🐀' },
        { id: 'panda', name: 'Panda', icon: '🐼' },
        { id: 'bear', name: 'Bear', icon: '🐻' },
        { id: 'lion', name: 'Lion', icon: '🦁' }
    ],
    outfits: [
        { id: 'outfit-g1', name: 'Outfit 1 (Girls)', icon: '👗' },
        { id: 'outfit-g2', name: 'Outfit 2 (Girls)', icon: '👚' },
        { id: 'outfit-g3', name: 'Outfit 3 (Girls)', icon: '👘' },
        { id: 'outfit-g4', name: 'Outfit 4 (Girls)', icon: '👙' },
        { id: 'outfit-b1', name: 'Outfit 1 (Boys)', icon: '🧥' },
        { id: 'outfit-b2', name: 'Outfit 2 (Boys)', icon: '👔' },
        { id: 'outfit-b3', name: 'Outfit 3 (Boys)', icon: '🥋' },
        { id: 'outfit-b4', name: 'Outfit 4 (Boys)', icon: '👕' }
    ],
    glasses: [
        { id: 'clear-round', name: 'Clear Round', icon: '👓' },
        { id: 'clear-square', name: 'Clear Square', icon: '🤓' },
        { id: 'sun-aviator', name: 'Sunglasses Aviator', icon: '🕶️' },
        { id: 'sun-catseye', name: 'Sunglasses Cat-Eye', icon: '😎' }
    ]
};

let currentShopTab = 'characters';
let userFaceMoji = { characters: null, outfits: null, glasses: null };

function openShop() {
    document.getElementById('shop-modal').classList.remove('hidden');
    renderShopItems();
}
function closeShop() {
    document.getElementById('shop-modal').classList.add('hidden');
}

function switchShopTab(tab, btnEl) {
    currentShopTab = tab;
    document.querySelectorAll('.shop-tab').forEach(t => t.classList.remove('active'));
    btnEl.classList.add('active');
    renderShopItems();
}

function renderShopItems() {
    const grid = document.getElementById('shop-grid');
    const items = FACE_MOJI_ITEMS[currentShopTab];
    grid.innerHTML = items.map(item => `
        <div class="shop-item ${userFaceMoji[currentShopTab] === item.id ? 'selected' : ''}"
             onclick="selectShopItem('${item.id}')">
            <div class="shop-item-icon">${item.icon}</div>
            <div class="shop-item-name">${item.name}</div>
        </div>
    `).join('');
    updateShopPreview();
}

function selectShopItem(itemId) {
    userFaceMoji[currentShopTab] = itemId;
    renderShopItems();
}

function updateShopPreview() {
    const preview = document.getElementById('shop-selection-preview');
    const pick = (cat) => {
        const item = FACE_MOJI_ITEMS[cat].find(i => i.id === userFaceMoji[cat]);
        return item ? item.icon : '—';
    };
    preview.textContent = `Preview: ${pick('characters')} ${pick('outfits')} ${pick('glasses')}`;
}

function saveFaceMoji() {
    if (!userFaceMoji.characters) {
        alert("Pick a character first!");
        return;
    }
    alert(`Face-moji saved (demo only): ${JSON.stringify(userFaceMoji)}`);
    closeShop();
}

// --- FRIENDS MODULE (per-community, backed by real data) ---
function renderFriends(groupId) {
    const container = document.getElementById('friends-list-container');
    const community = communities[groupId];
    if (!container || !community) return;

    const friends = community.friends || [];
    if (friends.length === 0) {
        container.innerHTML = `<p class="friends-empty">No friends in this community yet.</p>`;
        return;
    }

    // close friends float to the top
    const sorted = [...friends].sort((a, b) => (b.closeFriend ? 1 : 0) - (a.closeFriend ? 1 : 0));

    container.innerHTML = sorted.map(f => `
        <div class="friend-row" data-name="${escapeHtml(f.name)}">
            <div class="friend-info">
                <span class="friend-avatar">${f.avatar || '🙂'}</span>
                <span class="friend-name-text">${escapeHtml(f.name)}</span>
                <span class="heart-emoji ${f.closeFriend ? '' : 'hidden'}">😍</span>
            </div>
            <div class="friend-actions">
                <button class="action-sm-btn" onclick="toggleCloseFriend('${groupId}', '${escapeHtml(f.name)}')">${f.closeFriend ? '★ Unmark Close' : '⭐ Close Friend'}</button>
                <button class="action-sm-btn call-btn" onclick="requestCall('${escapeHtml(f.name)}')">📞 Call</button>
            </div>
        </div>
    `).join('');
}

function toggleCloseFriend(groupId, friendName) {
    const community = communities[groupId];
    if (!community) return;
    const friend = community.friends.find(f => f.name === friendName);
    if (!friend) return;

    friend.closeFriend = !friend.closeFriend;
    renderFriends(groupId);
    renderGlobalFriends();
    syncCommunity(groupId, { friends: community.friends });
}

// Request-based calling mechanism
function requestCall(friendName) {
    const sendReq = confirm(`Send an incoming call request to ${friendName}?`);
    if (sendReq) {
        setTimeout(() => {
            const accepted = confirm(`[Simulated] ${friendName} accepted your call request! Connect voice line now?`);
            if (accepted) {
                alert(`Secure voice call connected with ${friendName}.`);
            } else {
                alert(`Call session ended.`);
            }
        }, 600);
    }
}

function triggerGroupCall() {
    const confirmGroup = confirm("Send broadcast group call notification to active members in this community?");
    if (confirmGroup) {
        alert("Group call request dispatched. Waiting for participant approvals...");
    }
}

// Security Helper to avoid script injections in text
function escapeHtml(text) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ============================================================
// COMI — AI buddy widget
// Lightweight command parser, not a real language model.
// Swap parseBuddyCommand() for a fetch() to your own backend
// (e.g. an /api/chat route calling an LLM) when you're ready
// to make Comi genuinely conversational.
// ============================================================

let buddyOpenedOnce = false;

function toggleBuddy(forceOpen) {
    const panel = document.getElementById('buddy-panel');
    const ping = document.getElementById('buddy-ping');
    const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : panel.classList.contains('hidden');

    panel.classList.toggle('hidden', !shouldOpen);

    if (shouldOpen && !buddyOpenedOnce) {
        buddyOpenedOnce = true;
        ping.classList.add('hidden');
    }
    if (shouldOpen) {
        const input = document.getElementById('buddy-input');
        if (input) input.focus();
    }
}

function submitBuddyMessage() {
    const input = document.getElementById('buddy-input');
    const text = input.value.trim();
    if (!text) return;

    addBuddyMessage('user', escapeHtml(text));
    input.value = '';

    showBuddyTyping();
    setTimeout(() => {
        removeBuddyTyping();
        const reply = parseBuddyCommand(text);
        addBuddyMessage('bot', reply);
        animateBuddyTalk();
    }, 550 + Math.random() * 350);
}

function addBuddyMessage(sender, htmlContent) {
    const messages = document.getElementById('buddy-messages');
    const row = document.createElement('div');
    row.className = `buddy-msg ${sender}`;
    row.innerHTML = `<div class="buddy-bubble">${htmlContent}</div>`;
    messages.appendChild(row);
    messages.scrollTop = messages.scrollHeight;
}

function showBuddyTyping() {
    const messages = document.getElementById('buddy-messages');
    const row = document.createElement('div');
    row.className = 'buddy-msg bot buddy-typing';
    row.id = 'buddy-typing-row';
    row.innerHTML = `<div class="buddy-bubble"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>`;
    messages.appendChild(row);
    messages.scrollTop = messages.scrollHeight;
}

function removeBuddyTyping() {
    const row = document.getElementById('buddy-typing-row');
    if (row) row.remove();
}

function animateBuddyTalk() {
    document.querySelectorAll('.buddy-face').forEach(face => {
        face.classList.add('talking');
        setTimeout(() => face.classList.remove('talking'), 1100);
    });
}

function formatMention(name) {
    return `<span class="buddy-mention">@${escapeHtml(name)}</span>`;
}

// Parses a single line of input into a Comi reply.
function parseBuddyCommand(rawText) {
    const text = rawText.trim();

    // report @name
    let m = text.match(/^report\s+@?([\w .]+)/i);
    if (m) {
        const name = m[1].trim();
        return `Got it — I've flagged ${formatMention(name)} to the Supreme Leader for review. They'll take it from here.`;
    }

    // i like @name / like @name
    m = text.match(/^(?:i\s+)?like\s+@?([\w .]+)/i);
    if (m) {
        const name = m[1].trim();
        return `Noted 💛 I'll let ${formatMention(name)} know you liked them.`;
    }

    // find / search <query>
    m = text.match(/^(?:find|search)\s+(.+)/i);
    if (m) {
        const query = m[1].trim().toLowerCase();
        const matches = Object.values(communities).filter(c =>
            c.name.toLowerCase().includes(query)
        );
        if (matches.length === 0) {
            return `No communities matching "${escapeHtml(m[1].trim())}" yet — want to <button type="button" class="buddy-mention" style="background:none;border:none;cursor:pointer;padding:0;font:inherit;" onclick="closeCreateModal(); openCreateModal();">create one</button>?`;
        }
        const list = matches.map(c => `• ${escapeHtml(c.name)}`).join('<br>');
        return `Here's what I found for "${escapeHtml(m[1].trim())}":<br>${list}`;
    }

    // help
    if (/^help\b/i.test(text)) {
        return `Here's what I can do right now:<br>` +
            `• <code>find &lt;name&gt;</code> — search communities<br>` +
            `• <code>report @name</code> — flag someone to the Supreme Leader<br>` +
            `• <code>i like @name</code> — send a like<br>` +
            `More is coming as ComCon grows!`;
    }

    // greeting
    if (/^(hi|hey|hello|yo)\b/i.test(text)) {
        return `Hey there 👋 Try <code>find gamers</code> or <code>report @someone</code> — or just say <code>help</code>.`;
    }

    // fallback — no real NLU yet, be upfront and helpful
    return `I don't have a scripted answer for that yet — I only understand a few commands right now (try <code>help</code> to see them). Real free-form chat is on the roadmap once ComCon has a backend to think with.`;
}

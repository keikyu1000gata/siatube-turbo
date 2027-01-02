import { createRouter, createWebHistory } from "vue-router";
import HomeView from "@/views/HomeView.vue";
const VideoPlayer = () => import("@/views/VideoPlayer.vue");
const SearchView = () => import("@/views/SearchView.vue");
const ChannelView = () => import("@/views/ChannelView.vue");
const Playlist = () => import("@/components/playlist/Playlist.vue");
const SubscriptionsView = () => import("@/views/SubscriptionsView.vue");
const PlaylistsView = () => import("@/views/PlaylistsView.vue");
const HistoryView = () => import("@/views/HistoryView.vue");
const SettingsView = () => import("@/views/SettingsView.vue");
const ShortsView = () => import("@/views/ShortsView.vue");

const routes = [
  {
    path: "/", 
    name: "Home",
    component: HomeView,
  },
  {
    path: "/watch",
    name: "VideoPlayer",
    component: VideoPlayer,
    props: (route) => ({ videoId: route.query.v }),
  },
  {
    path: "/shorts",
    name: "Shorts",
    component: ShortsView,
  },
  {
    path: "/shorts/:id",
    name: "ShortsVideo",
    component: ShortsView,
  },
  {
    path: "/search",
    name: "Search",
    component: SearchView,
    props: (route) => ({ query: route.query.q || "" }),
  },
  {
    path: "/channel/:id",
    name: "Channel",
    component: ChannelView,
    props: (route) => ({ channelId: route.params.id }),
  },
  {
    path: "/playlist", 
    name: "Playlist",
    component: Playlist,
    props: (route) => ({
      playlistId: route.query.list || "", 
    }),
  },
  {
    path: "/subscriptions",
    name: "Subscriptions",
    component: SubscriptionsView,
  },
  {
    path: "/playlists",
    name: "Playlists",
    component: PlaylistsView,
  },
  {
    path: "/history",
    name: "History",
    component: HistoryView,
  },
  {
    path: "/settings",
    name: "Settings",
    component: SettingsView,
  },
  {
    path: "/:pathMatch(.*)*",
    name: "NotFound",
    redirect: "/",
  },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
});

export default router;

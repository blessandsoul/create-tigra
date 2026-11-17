import { createSlice } from '@reduxjs/toolkit';

import type { PayloadAction } from '@reduxjs/toolkit';
import type { IAuthState, IUser } from '../types/auth.types';

/**
 * The state before anything is known. `isInitializing` is true until the
 * start-up "who am I" check answers; makeStore (store/index.ts) starts it as
 * false when the visitor holds no session marker, since then nothing is asked.
 */
export const initialAuthState: IAuthState = {
  user: null,
  isAuthenticated: false,
  isInitializing: true,
  isLoggingOut: false,
  logoutFailed: false,
};

const authSlice = createSlice({
  name: 'auth',
  initialState: initialAuthState,
  reducers: {
    setUser: (state, action: PayloadAction<IUser>) => {
      state.user = action.payload;
      state.isAuthenticated = true;
      state.isInitializing = false;
      state.isLoggingOut = false;
      state.logoutFailed = false;
    },
    setInitialized: (state) => {
      state.isInitializing = false;
    },
    blockSession: () => ({
      ...initialAuthState,
      isInitializing: false,
      isLoggingOut: true,
    }),
    markLogoutFailed: (state) => {
      state.logoutFailed = true;
    },
    logout: () => ({ ...initialAuthState, isInitializing: false }),
  },
});

export const { setUser, setInitialized, blockSession, markLogoutFailed, logout } = authSlice.actions;
export default authSlice.reducer;

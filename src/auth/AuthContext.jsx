import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import {
  FacebookAuthProvider,
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from 'firebase/auth'
import { firebaseAuth, isFirebaseConfigured } from './firebase.js'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!firebaseAuth) {
      setLoading(false)
      return undefined
    }

    return onAuthStateChanged(firebaseAuth, (currentUser) => {
      setUser(currentUser)
      setLoading(false)
    })
  }, [])

  const value = useMemo(() => ({
    user,
    loading,
    isConfigured: isFirebaseConfigured,
    signIn: (email, password) => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      return signInWithEmailAndPassword(firebaseAuth, email, password)
    },
    signInWithGoogle: () => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      return signInWithPopup(firebaseAuth, new GoogleAuthProvider())
    },
    signInWithFacebook: () => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      const provider = new FacebookAuthProvider()
      provider.addScope('email')
      return signInWithPopup(firebaseAuth, provider)
    },
    register: async (email, password, displayName) => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      const credential = await createUserWithEmailAndPassword(firebaseAuth, email, password)
      if (displayName.trim()) await updateProfile(credential.user, { displayName: displayName.trim() })
      return credential
    },
    sendPasswordReset: (email) => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      return sendPasswordResetEmail(firebaseAuth, email)
    },
    signOut: () => {
      if (!firebaseAuth) throw new Error('Firebase chưa được cấu hình.')
      return signOut(firebaseAuth)
    },
  }), [loading, user])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth phải được dùng bên trong AuthProvider.')
  return context
}

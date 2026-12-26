
package com.example.data.local

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.dataStore: DataStore<Preferences> by
preferencesDataStore(name = "rescuelink_session")

class SessionPreferences(private val context: Context) {

    private object Keys {
        val LOGGED_IN_USER_ID = stringPreferencesKey("logged_in_user_id")
        val IS_OFFLINE_MODE = booleanPreferencesKey("is_offline_mode")
        val DEVICE_ID = stringPreferencesKey("persistent_device_id")
        val AUTH_TOKEN = stringPreferencesKey("auth_token")
        val USER_ROLE = stringPreferencesKey("user_role")
    }

    val loggedInUserId: Flow<String?> =
        context.dataStore.data.map { it[Keys.LOGGED_IN_USER_ID] }

    val isOfflineMode: Flow<Boolean> =
        context.dataStore.data.map { it[Keys.IS_OFFLINE_MODE] ?: false }

    val authToken: Flow<String?> =
        context.dataStore.data.map { it[Keys.AUTH_TOKEN] }

    val userRole: Flow<String?> =
        context.dataStore.data.map { it[Keys.USER_ROLE] }

    suspend fun getUserRole(): String? {
        return userRole.first()
    }

    suspend fun setUserRole(role: String?) {
        context.dataStore.edit { prefs ->
            if (role.isNullOrBlank()) {
                prefs.remove(Keys.USER_ROLE)
            } else {
                prefs[Keys.USER_ROLE] = role.uppercase()
            }
        }
    }

    suspend fun setAuthToken(token: String?) {
        context.dataStore.edit { prefs ->
            if (token.isNullOrBlank()) {
                prefs.remove(Keys.AUTH_TOKEN)
            } else {
                prefs[Keys.AUTH_TOKEN] = token
            }
        }
    }

    suspend fun getOrCreateDeviceId(): String {
        var existing: String? = null

        context.dataStore.edit { prefs ->
            val current = prefs[Keys.DEVICE_ID]

            if (!current.isNullOrBlank()) {
                existing = current
            } else {
                val generated = "RL-" +
                        java.util.UUID.randomUUID()
                            .toString()
                            .replace("-", "")
                            .take(4)
                            .uppercase()

                prefs[Keys.DEVICE_ID] = generated
                existing = generated
            }
        }

        return existing ?: "RL-0001"
    }

    suspend fun setLoggedInUserId(uniqueUserId: String?) {
        context.dataStore.edit { prefs ->
            if (uniqueUserId == null) {
                prefs.remove(Keys.LOGGED_IN_USER_ID)
            } else {
                prefs[Keys.LOGGED_IN_USER_ID] = uniqueUserId
            }
        }
    }

    suspend fun setOfflineMode(offline: Boolean) {
        context.dataStore.edit { prefs ->
            prefs[Keys.IS_OFFLINE_MODE] = offline
        }
    }
}

    // Sesi tersimpan: sembunyikan layar login (hindari kedipan) tetapi tutup aplikasi sampai sesi terverifikasi
    try {
      var _a = JSON.parse(localStorage.getItem('intra_obs_auth_v1') || 'null');
      if (_a && _a.refreshToken) {
        document.getElementById('login-screen').classList.add('hidden');
        document.getElementById('auth-pending-cover').classList.remove('hidden');
      }
    } catch (e) {}
  

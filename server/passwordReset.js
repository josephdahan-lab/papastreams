import crypto from 'crypto';
import nodemailer from 'nodemailer';
import fs from 'fs/promises';

/**
 * Password Reset Manager
 * Handles password reset tokens, validation, and email sending
 */
export default class PasswordResetManager {
  constructor(resetTokensFile) {
    this.resetTokensFile = resetTokensFile;
    this.resetTokens = {}; // token -> { userId, username, email, expiresAt, createdAt }
    this.transporter = null;
    this._saveTokensTimer = null;
    this.TOKEN_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
  }

  /**
   * Initialize the email transporter
   * Supports Gmail with app password or custom SMTP
   */
  initializeTransporter(config) {
    if (!config) {
      console.warn('⚠️ Password reset email not configured. Tokens will be logged to console.');
      this.transporter = null;
      return;
    }

    try {
      if (config.type === 'gmail') {
        this.transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: {
            user: config.email,
            pass: config.password,
          },
        });
      } else if (config.type === 'smtp') {
        this.transporter = nodemailer.createTransport({
          host: config.host,
          port: config.port,
          secure: config.secure ?? true,
          auth: {
            user: config.user,
            pass: config.password,
          },
        });
      }

      console.log('✅ Email transporter initialized');
    } catch (error) {
      console.error('❌ Failed to initialize email transporter:', error.message);
      this.transporter = null;
    }
  }

  /**
   * Load reset tokens from file
   */
  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.resetTokensFile, 'utf8'));
      this.resetTokens = data || {};
      // Clean expired tokens
      this._cleanExpiredTokens();
    } catch {
      this.resetTokens = {};
    }
  }

  /**
   * Generate a reset token and send email to user
   */
  async requestPasswordReset(user, userEmail) {
    if (!user || !user.id || !userEmail) {
      throw new Error('Invalid user or email');
    }

    // Generate a 6-digit code and a token
    const resetCode = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
    const resetToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + this.TOKEN_EXPIRY_MS;

    // Store the token
    this.resetTokens[resetToken] = {
      userId: user.id,
      username: user.username,
      email: userEmail,
      resetCode,
      expiresAt,
      createdAt: Date.now(),
    };

    await this._saveTokens();

    // Send email
    await this._sendResetEmail(userEmail, user.username, resetCode, resetToken);

    return {
      success: true,
      message: 'Password reset code sent to email',
      resetToken, // Return token for client to use (expires in 24h)
    };
  }

  /**
   * Send password reset email
   */
  async _sendResetEmail(email, username, resetCode, resetToken) {
    const resetLink = `${process.env.APP_URL || 'http://localhost:3000'}/reset-password?token=${resetToken}&code=${resetCode}`;

    const mailOptions = {
      from: process.env.EMAIL_FROM || process.env.EMAIL_USER,
      to: email,
      subject: 'PapaStreams Password Reset',
      html: `
        <h2>Password Reset Request</h2>
        <p>Hi ${username},</p>
        <p>You requested a password reset for your PapaStreams account.</p>
        <p>Your reset code is: <strong>${resetCode}</strong></p>
        <p><a href="${resetLink}">Click here to reset your password</a></p>
        <p>Or manually enter this code: ${resetCode}</p>
        <p>This code will expire in 24 hours.</p>
        <p>If you didn't request this, please ignore this email.</p>
      `,
      text: `
Password Reset Request

Hi ${username},

You requested a password reset for your PapaStreams account.

Your reset code is: ${resetCode}

Reset link: ${resetLink}

This code will expire in 24 hours.

If you didn't request this, please ignore this email.
      `,
    };

    if (this.transporter) {
      try {
        await this.transporter.sendMail(mailOptions);
        console.log(`📧 Password reset email sent to ${email}`);
      } catch (error) {
        console.error('❌ Failed to send reset email:', error.message);
        throw new Error('Failed to send reset email. Please try again.');
      }
    } else {
      // Development mode - log to console
      console.log(
        `\n🔐 PASSWORD RESET CODE FOR ${username}:\n` +
        `   Code: ${resetCode}\n` +
        `   Token: ${resetToken}\n` +
        `   Link: ${resetLink}\n`
      );
    }
  }

  /**
   * Validate reset token and code
   */
  validateResetToken(token, code) {
    if (!token || !code) {
      throw new Error('Missing reset token or code');
    }

    const tokenData = this.resetTokens[token];

    if (!tokenData) {
      throw new Error('Invalid or expired reset token');
    }

    if (Date.now() > tokenData.expiresAt) {
      delete this.resetTokens[token];
      this._saveTokens().catch(console.error);
      throw new Error('Reset code has expired');
    }

    if (tokenData.resetCode !== code) {
      throw new Error('Invalid reset code');
    }

    return tokenData;
  }

  /**
   * Complete password reset and clear token
   */
  async completePasswordReset(token, code) {
    const tokenData = this.validateResetToken(token, code);

    // Delete the token after successful validation
    delete this.resetTokens[token];
    await this._saveTokens();

    return tokenData.userId;
  }

  /**
   * Remove a specific reset token
   */
  async revokeResetToken(token) {
    if (this.resetTokens[token]) {
      delete this.resetTokens[token];
      await this._saveTokens();
    }
  }

  /**
   * Clean expired tokens
   */
  _cleanExpiredTokens() {
    const now = Date.now();
    for (const [token, data] of Object.entries(this.resetTokens)) {
      if (now > data.expiresAt) {
        delete this.resetTokens[token];
      }
    }
  }

  /**
   * Save tokens to file
   */
  async _saveTokens() {
    clearTimeout(this._saveTokensTimer);
    this._saveTokensTimer = setTimeout(() => {
      fs.writeFile(this.resetTokensFile, JSON.stringify(this.resetTokens, null, 2)).catch(e =>
        console.error('saveTokens failed:', e)
      );
    }, 1000);
  }
}

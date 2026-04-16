#!/bin/bash

# 1. Rebuild and Deploy Backend (Google Cloud Run)
echo "🚀 Building and Deploying Backend to Cloud Run..."
cd backend
# This forces a fresh container build from your latest local code
gcloud run deploy ideatracker-backend --source . --region us-central1 --quiet

# 2. Rebuild and Deploy Frontend (Firebase Hosting)
echo "🌐 Building and Deploying Frontend to Firebase..."
cd ..
npm run build
npx firebase deploy --only hosting --project research-ideation-tracking

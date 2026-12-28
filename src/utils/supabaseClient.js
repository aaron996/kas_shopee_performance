import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = 'https://hfzhcsupgzrcsdexloto.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhmemhjc3VwZ3pyY3NkZXhsb3RvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg0MjI4NzUsImV4cCI6MjExMzk5ODg3NX0.2pw36z7mAfWbpHLJT8yjKoDzuhmJbd5B7HDSs4laHZ0';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
